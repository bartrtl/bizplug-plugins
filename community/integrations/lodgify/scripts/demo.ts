// The whole adapter on your machine in one command, with the tests' stand-in for Lodgify: no Lodgify account, no
// BizPlug account, no database, no keys to make. It connects, lists the rentals, reads a calendar, gets a signed
// quote and sends a booking request, each call signed the way BizPlug signs it.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url='https://casa.example/book?in={check_in}'     with a booking page: offers a link too
import { demo } from "../../kit/src/index.ts";
import { lodgify } from "../src/app.ts";
import { fakeLodgify, KEY } from "../test/helpers.ts";

await demo(lodgify, { fetch: fakeLodgify().fetch as never, fields: { api_key: KEY }, book: "host_confirms" });
