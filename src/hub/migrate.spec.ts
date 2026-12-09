import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { fixtures } from "../../test/fixtures/github.ts";
import { connect, deliverSeq, issueToken, readBacklog } from "../../test/hub.ts";
import { defineMigration, migrate, schemaVersion } from "./migrate.ts";
import { migrations } from "./migrations/index.ts";
import { eventsAfter, hubId } from "./store.ts";

afterEach(async () => {
	await reset();
});

const hub = () => env.HUB.getByName("hub");

/** A later step like the one the plan expects: a new column old rows need filled in. */
const addHeadRef = defineMigration(migrations.length + 1, (sql) => {
	sql.exec("ALTER TABLE branch_prs ADD COLUMN head_ref TEXT");
	sql.exec("UPDATE branch_prs SET head_ref = 'refs/heads/' || branch");
});

describe("schema migrations", () => {
	it("should bring a new hub to the newest schema", async () => {
		// Act
		const version = await runInDurableObject(hub(), (_hub, state) =>
			schemaVersion(state.storage.sql),
		);

		// Assert
		expect(version).toBe(migrations.length);
	});

	it("should upgrade a hub on an older schema with its events, tokens and id intact", async () => {
		// Arrange
		const token = await issueToken("laptop", ["*"]);
		await deliverSeq(fixtures["pull_request.opened"]);
		await deliverSeq(fixtures["workflow_run.completed"]);
		const before = await runInDurableObject(hub(), (_hub, state) => ({
			id: hubId(state.storage.sql),
			events: eventsAfter(state.storage.sql, 0),
			links: state.storage.sql.exec("SELECT * FROM branch_prs").toArray(),
		}));

		// Act
		const upgraded = await runInDurableObject(hub(), (_hub, state) => {
			const result = migrate(state.storage, [...migrations, addHeadRef]);
			return {
				result,
				version: schemaVersion(state.storage.sql),
				id: hubId(state.storage.sql),
				events: eventsAfter(state.storage.sql, 0),
				links: state.storage.sql.exec("SELECT * FROM branch_prs").toArray(),
			};
		});
		const stream = await connect(token, 0);
		const { seqs } = await readBacklog(stream);

		// Assert
		expect(upgraded.result).toEqual({ from: migrations.length, to: migrations.length + 1 });
		expect(upgraded.version).toBe(migrations.length + 1);
		expect(upgraded.id).toBe(before.id);
		expect(upgraded.events).toEqual(before.events);
		expect(before.links.length).toBeGreaterThan(0);
		expect(upgraded.links).toEqual(
			before.links.map((link) => ({ ...link, head_ref: `refs/heads/${String(link.branch)}` })),
		);
		expect(seqs).toEqual(before.events.map((event) => event.seq));
	});

	it("should adopt a hub from before versioning without losing its data", async () => {
		// Arrange
		await deliverSeq(fixtures["pull_request.opened"]);
		const before = await runInDurableObject(hub(), (_hub, state) => {
			state.storage.sql.exec("DELETE FROM meta WHERE key = 'schema_version'");
			return { id: hubId(state.storage.sql), events: eventsAfter(state.storage.sql, 0) };
		});

		// Act
		const after = await runInDurableObject(hub(), (_hub, state) => ({
			result: migrate(state.storage, migrations),
			id: hubId(state.storage.sql),
			events: eventsAfter(state.storage.sql, 0),
		}));

		// Assert
		expect(after.result).toEqual({ from: 0, to: migrations.length });
		expect(after.id).toBe(before.id);
		expect(after.events).toEqual(before.events);
	});

	it("should run each step only once", async () => {
		// Act
		const results = await runInDurableObject(hub(), (_hub, state) => [
			migrate(state.storage, [...migrations, addHeadRef]),
			// addHeadRef's ALTER TABLE throws if it runs twice.
			migrate(state.storage, [...migrations, addHeadRef]),
		]);

		// Assert
		const latest = migrations.length + 1;
		expect(results).toEqual([
			{ from: migrations.length, to: latest },
			{ from: latest, to: latest },
		]);
	});

	it("should roll back a step that fails and stay on the last version that finished", async () => {
		// Arrange
		const broken = defineMigration(migrations.length + 1, (sql) => {
			sql.exec("CREATE TABLE half_done (id INTEGER)");
			sql.exec("SELECT * FROM no_such_table");
		});

		// Act
		const outcome = await runInDurableObject(hub(), (_hub, state) => {
			let error: unknown;
			try {
				migrate(state.storage, [...migrations, broken]);
			} catch (caught) {
				error = caught;
			}
			const tables = state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name = 'half_done'")
				.toArray();
			return { failed: error instanceof Error, version: schemaVersion(state.storage.sql), tables };
		});

		// Assert
		expect(outcome).toEqual({ failed: true, version: migrations.length, tables: [] });
	});

	it("should refuse storage written by a newer hub", async () => {
		// Act
		const message = await runInDurableObject(hub(), (_hub, state) => {
			state.storage.sql.exec(
				"UPDATE meta SET value = ? WHERE key = 'schema_version'",
				String(migrations.length + 1),
			);
			try {
				migrate(state.storage, migrations);
				return "migrated";
			} catch (error) {
				return String(error);
			}
		});

		// Assert
		expect(message).toContain("Deploy the newer hub");
	});

	it("should refuse steps out of order", async () => {
		// Arrange
		const skipped = defineMigration(migrations.length + 2, () => {});

		// Act
		const message = await runInDurableObject(hub(), (_hub, state) => {
			try {
				migrate(state.storage, [...migrations, skipped]);
				return "migrated";
			} catch (error) {
				return String(error);
			}
		});

		// Assert
		expect(message).toContain(`declares version ${migrations.length + 2}`);
	});
});
