// The whole adapter on your machine in one command, with the tests' stand-in for Hospitable: no Hospitable account,
// no BizPlug account, no database, no keys to make. It connects with an access token, lists the properties, reads a
// calendar, gets a signed quote and asks for its booking link, each call signed the way BizPlug signs it.
//   npm run demo                                                           plays and exits
//   npm run demo -- --keep                                                 then keeps serving on 127.0.0.1
//   npm run demo -- property_ids=7b1d0c2e-5a4f-4e3d-9c8b-6a5f4e3d2c1b      offers a property the account does not list
// It plays the form connection (a Personal Access Token). The other way, signing in to Hospitable, takes a browser:
// test/oauth.test.ts walks through it against the same stand-in.
import { demo } from "../../kit/src/index.ts";
import { hospitable } from "../src/app.ts";
import { fakeHospitable, PAT } from "../test/helpers.ts";

// The stand-in answers at Hospitable's own addresses and takes an access token, so what this shell sets for the real
// Hospitable is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("HOSPITABLE_")) delete process.env[name];

await demo(hospitable, { fetch: fakeHospitable().fetch as never, fields: { access_token: PAT }, book: "partner_link" });
