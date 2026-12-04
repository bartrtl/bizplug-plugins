/** Runs the adapter on node:http. `npm start`, or `npm run dev` with nothing to set; PORT (default 8787). */
import { main } from "../../src/index.ts";
import { adapter } from "./app.ts";

if (import.meta.main) await main([adapter]);
