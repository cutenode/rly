// The CLI logs to files in real use. Tests keep the wide events out of their output.
import { initLogger } from "evlog";

initLogger({ env: { service: "rly" }, silent: true });
