# Lodgify Public API: the facts this adapter rests on

Read on 2 December 2026 from https://docs.lodgify.com (index: https://docs.lodgify.com/llms.txt; each page also as
`<page>.md`, which holds the page's OpenAPI definition). The `.md` pages sit behind a browser check, so they were read
in a browser. Server: `https://api.lodgify.com`. **No call was made to Lodgify.** Page names below are the last part
of `https://docs.lodgify.com/reference/<page>` or `/docs/<page>`.

## Access
- **API key in the `X-ApiKey` header** (every reference page, `securitySchemes.ApiKey`: "Lodgify Public Api key").
  Where a user finds the key is not in these docs.
- Requests and responses are JSON only (docs/getting-started-1).
- **Errors** (docs/errors): 4xx/5xx with `{ message, code, correlation_id, event_id }`. The guide's example has a
  numeric `code` (999); the OpenAPI definitions type `code` as a name (`NotAuthorized`). docs/error-codes maps them:
  666 Unknown, 901 NoRateDefined, 902 MinStayRequired, 903 BookingStatusUnknown, 904 BookingMessageTypeNotAllowed,
  905 BookingNoRooms, 906 BookingCannotChangeStatus, 907 EnquiryAlreadyUpgraded, 908 BookingPaymentNotValid,
  909 ArrivalNotValid, 910 DepartureNotValid, 911 PropertyNotAvailable, 920 CaptchaInvalid, 930 StripeError,
  940 ValidationError, 950 PaymentError, 996 ArgumentError, 997 NotFound, 998 NotImplemented, 999 NotAuthorized.
  The v1 reservation and v2 definitions also name `MaxStayExceeded` and `BookingReadOnly` (no number published).
- **Rate limits** (docs/rate-limits): v1 600 requests a minute, v2 750; over the limit answers 429 "alongside a
  message". No `Retry-After` is documented. "We allow a limited number of API Keys ... for each integration built by
  an unregistered third-party software provider"; providers are asked to register with Lodgify's partnership team
  (https://www.lodgify.com/partners/).

## Properties and room types
- `GET /v2/properties?page&size&includeCount` (getallpropertiesasync): `size` max 50, default 50; answer
  `{ count?, items: PropertyDto[] }`. PropertyDto: `id` (int), `name`, `description`, `image_url`, `currency_code`,
  `is_active` ("if the property is active or not (meaning if is linked to a valid website)"), `rooms: [{ id, name }]`.
  No web address of the property is in it.
- `GET /v2/properties/{id}/rooms` (propertiesapi_v_getallrooms_get): a list of RoomDetailsDto: `id`, `name`,
  `description`, `image_url`, `max_people` ("Maximum number of people the room can host"), `units` ("Number of units
  (same room type) that this room has"), `bedrooms`, `bathrooms`, `pets_allowed` (boolean or null).
- "most rentals on Lodgify have only a single room type id" (ratescalendar).

## Availability
- `GET /v1/availability/{propertyId}/{roomTypeId}?periodStart&periodEnd` (get_v1-availability-propertyid-roomtypeid):
  a list of `{ property_id, room_type_id, period_start, period_end ("(inclusive)"), available (units), total_units,
  is_available ("not closed and has unoccupied units"), booking_ids, closed_period_id }`. The dates are typed
  date-time.
- v2 (`GET /v2/availability/{propertyId}/{roomTypeId}?start&end`, getcalendarbyroomtype) gives periods with `start`,
  `end`, `available`; whether `end` is inclusive is not said there, so v1 is used.
- Not stated: whether a period's days are nights, so whether a booking's day of departure is in its period.

## Rates
- `GET /v1/rates/calendar?houseId&roomTypeId&startDate&endDate` (ratescalendar; dates `yyyy-MM-dd`, both inclusive,
  "Rates start from this night"): a list of `{ date, is_default, prices: [{ min_stay, max_stay, price_per_day }] }`.
  "Rates can be either Default or per date. The appropriate default rate (that is, the one with a matching min/max
  stay to the requested stay) will be applied for dates with no date-specific rate."
- `price_per_day` is `Money`: a decimal number (`example: 123.45`), not minor units.
- `GET /v2/rates/settings?houseId` (ratesettings-v2): `currency_code`, `check_in_hour` ("minimum hour allowed to check
  in") and `check_out_hour` ("maximum hour allowed to check out"), -1 flexible or 0 to 23; `bookability` (0 instant
  booking, 1 booking request, 2 enquiry only), `booking_window_days`, `advance_notice_days`, `preparation_time_days`,
  fees, taxes, promotions.

## Quote
- `GET /v1/quote/{propertyId}?arrival&departure&roomTypes[0].Id&roomTypes[0].guest_breakdown.adults...`
  (get_v1-quote-propertyid-1): "Calculates the price and details for a potential booking ... Returns a list of quotes
  for different rate plans." The page's own example writes the parameters that way; `roomTypes[0].People` is
  deprecated ("Use GuestBreakdown.Adults instead"). `guest_breakdown` has `adults`, `children`, `infants`, `pets`.
- QuoteDto: `currency` (code), `rent` ("total rental cost ... excluding fees and taxes"), `discount` ("total discount
  amount applied to the rental cost"), `fees: [{ type, name, value }]`, `add_ons: [{ name, value }]`, `taxes`
  (number), `security_deposit`, `reservation_deposit`, `total` ("The final total amount payable for the booking,
  including rent, fees, taxes, and add-ons"), `warnings: [{ type (an error code name), message }]`, `rate_type.name`.
  Amounts are decimal numbers. No quote id, no expiry and no booking link.
- 400, 401, 404 and 500 answer the error object. Which stays answer an error and which a warning is not stated.
- v2 (`GET /v2/quote/{propertyId}`, get_v2-quote-propertyid) has `total_including_vat` (nullable), `amount_gross` and
  price types; which of them is the amount the guest pays is not stated, so v1 is used.

## Enquiries and bookings
- `POST /v1/reservation/enquiry` (post_v1-reservation-enquiry-1): body `{ arrival, departure (yyyy-MM-dd),
  guest_breakdown (required), property_id, room_type_id, guest: { guest_name: { first_name, last_name, full_name }
  (required), email, phone }, source_text ("textual content or description of the enquiry source"), messages, ... }`;
  answers 201 with the enquiry's id (an integer).
- `GET /v1/reservation/enquiry/{id}` (getenquirybyid-1): `status` (string), `upgraded_booking_id` ("Booking
  Identifier associated with the upgraded enquiry"), `is_deleted`.
- `GET /v1/reservation/booking/{id}` (getbookingbyid-1): `status` (string). Booking statuses are
  `Open | Booked | Declined | Tentative` (post_v1-reservation-booking-1).
- `POST /v1/reservation/booking` creates a booking with a `status` and an optional `total`; `PUT .../{id}/tentative`,
  `/book` ("updates the availability calendar accordingly"), `/decline`; `DELETE .../{id}` moves it to the trash. A v2
  booking has `tentative_expires_at`.
- Payment links (`GET|POST /v1/reservation/booking/{id}/quote/paymentLink`) are for an existing booking. No endpoint
  records a payment taken elsewhere; a booking's transactions are read-only.

## Not in the documentation
- A property's public web address, or a link that opens its booking page for given dates.
- Whether a tentative booking blocks the calendar, and for how long.
- The time zone of "today" and of the dates.
- Any limit on the date range of an availability or rates call.
