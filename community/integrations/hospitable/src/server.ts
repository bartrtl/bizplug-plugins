/** Runs the adapter on node:http. `npm start`, or `npm run dev` with nothing to set; PORT (default 8787). */
import { main } from "../../kit/src/index.ts";
import { hospitable } from "./app.ts";

if (import.meta.main) await main([hospitable]);
