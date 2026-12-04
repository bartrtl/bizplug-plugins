/** Runs the example adapter. `node example/server.ts --dev` needs nothing set. */
import { main } from "../src/index.ts";
import { harbourExample } from "./adapter.ts";

if (import.meta.main) await main([harbourExample]);
