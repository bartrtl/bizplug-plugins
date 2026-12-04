// The whole adapter on your machine in one command, with the tests' stand-in for Starter PMS: no account anywhere,
// no database, no keys to make. It connects, lists the rooms, reads a calendar, gets a signed quote and makes a
// hold, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url=https://casa-azul.example/book    with a booking page: a booking link is offered too
import { demo } from "../../src/index.ts";
import { adapter } from "../src/app.ts";
import { KEY, fakePms } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.STARTER_API_BASE;
await demo(adapter, { fetch: fakePms().fetch, fields: { api_key: KEY }, book: "bizplug_checkout" });
