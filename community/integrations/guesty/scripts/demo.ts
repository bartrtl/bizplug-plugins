// The whole adapter on your machine in one command, with the tests' stand-in for Guesty: no Guesty account, no
// BizPlug account, no database, no keys to make. It connects with a client id and secret, lists the listings, reads a
// calendar, gets a signed quote, holds the stay for BizPlug's checkout and releases the hold, each call signed the way
// BizPlug signs it.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url='https://villa.example/book?in={check_in}'    with a booking page: offers a link too
import { demo } from "../../kit/src/index.ts";
import { guesty } from "../src/app.ts";
import { CLIENT_ID, CLIENT_SECRET, fakeGuesty } from "../test/helpers.ts";

// The stand-in answers at Guesty's own addresses, so what this shell sets for the real Guesty is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("GUESTY_")) delete process.env[name];

await demo(guesty, { fetch: fakeGuesty().fetch as never, fields: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET }, book: "bizplug_checkout" });
