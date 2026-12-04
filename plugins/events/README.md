# BizPlug Events & Conferences

Version 0.91.0. Venue availability, pricing and date holds for events & conferences businesses.

- Main function: Venue availability, pricing and date holds
- MCP server URL: `https://mcp.bizplug.ai/plugin/events` (streamable HTTP, no sign-in)
- A business's own plug-in: `https://mcp.bizplug.ai/plugin/events/<business>`
- About this plug-in: https://www.bizplug.ai/industries/events

## What a customer can do

- **Venue availability**: See which spaces are free for your dates and headcount.
- **Request a date hold**: Ask to hold a space on your dates. The venue confirms it.
- **Ask a question**: Answers from the business's own information: schedule, venue, tickets and parking.
- **Hold status**: Check a hold request with its reference.
- **Contact the business**: Phone, email, website and opening hours.

## Tools

| Tool | What it does |
| --- | --- |
| `show_menu` | Return this plug-in's menu: what the customer can do here, each with a short title, a one-line description and a question to try. Call it when the customer asks what this can do, asks for a menu or options, or opens without a question. ChatGPT shows the menu as a card with a button and a short form for each option; where there is no card, show the options exactly as returned (same titles, same order). Creates nothing. |
| `check_venue_availability` | Check which venue spaces are free on the customer's dates for their headcount, with the published rate and total. Creates nothing. |
| `request_venue_hold` | Send a hold request for the chosen venue space and dates to the business. Use only once the customer has chosen a space. The business confirms the hold; nothing is charged in chat. |
| `get_hold_status` | Look up the status of a hold request by its reference. |
| `get_business_info` | Answer a general question about this events & conferences business using only its published profile: schedule, venue, tickets and parking. Creates nothing. If the profile does not cover the question, say so and use get_contact. |
| `get_contact` | Return the business's published contact details and opening hours for anything the other tools cannot do. |
| `open_form` | Open one of this events & conferences business's own forms (an application, registration, survey or intake form it published in Google Forms, Typeform, Jotform, Tally or another form tool) as a link with what the customer already said filled in. Use it when the customer wants to apply, register, sign up, give feedback or do what one of the forms is for. Nothing is submitted: the customer checks the form and submits it on the form tool's page. |
| `get_agenda` | List the sessions of this show or conference from the agenda it published, by day, with times, formats and speakers; optionally one day or sessions matching words (a topic, a speaker, a format). Says when the event is over. Creates nothing. |
| `find_speakers` | Find the speakers the event published, by name, company or topic, each with their role, published bio and the sessions they speak in. Creates nothing. |
| `find_exhibitors` | Find the exhibitors and sponsors the event published, by name, what they do or a category, each with its published website and company contact details. Creates nothing and sends nothing: the customer contacts a company directly, and nobody introduces or forwards. |
| `who_to_meet` | Suggest who the person should meet at this show or conference: the exhibitors and sponsors (default 5) and the speakers (up to 3) whose published entries mention most of what the person looks for, each with the words that matched, its published contact details and, for a speaker, the sessions to catch them in. Fill looking_for from what the person told you about their company, their goals and who they hope to find, and offers from what they sell; never invent facts about the person, and ask one or two short questions first if you know nothing. This is keyword matching on what the event published, not a recommendation. Creates nothing and sends nothing: the person contacts a company directly, and you may draft a first message for them to send themselves. |
| `request_meeting` | Ask one exhibitor of this event for a meeting, on the person's behalf, through the event's own msg2ai account: the request is saved there, and the event's WhatsApp assistant messages the exhibitor and confirms to the person on WhatsApp. Only where the event connected msg2ai, and only for an exhibitor that published a phone number with its country code. Takes the exhibitor's name as listed, the person's own name and own WhatsApp number with its country code, a short subject, optionally one of the event's free meeting times, and consent: true, given only when the person agreed to be messaged on WhatsApp by the event. Use only once the person chose the exhibitor and gave their own number. The exhibitor answers on WhatsApp; nothing is booked here. |
| `get_meeting_times` | List the free meeting times this event set up in its msg2ai account, each with its day, start and end on the event's own clock and its table or room, and the id to pass to the meeting request as time. Returns none when the event set up no times: a request then carries no time, and the person says when they are free in the message. Creates nothing and holds nothing. |
| `my_calendar` | Open the attendee's own calendar for this event from the event's msg2ai account, with their own agenda link from the event's WhatsApp chat: the sessions they saved and their accepted meetings, save or remove a session, and, for an attendee, the other attendees who agreed to meeting requests and a request to one of them. Called by the card only. |
| `send_event_enquiry` | Send the customer's enquiry about exhibiting, sponsoring, visiting, speaking or anything else to the event's organisers, with a reference. Use only once the customer has given the details and agrees to send it. The organisers reply by email; nothing is booked or paid. |
| `take_survey` | Send this business's short survey to the customer's own WhatsApp number, from the business's WA Surveys account. Takes the number with its country code and consent: true, given only when the customer agreed to receive it. Use only once the customer asked for the survey and gave their own number. |
| `my_registration` | Open the customer's own registration with this business in its Ticket Tailor or Humanitix account, after a 6-digit code sent to the email they registered with, and change the name, email or phone on it. Called by the card only. |
| `find_tickets` | List this business's upcoming events from its own ticketing account (Ticket Tailor or Humanitix), each with its dates, place, ticket types, prices, whether tickets are on sale and, where the business shows it, how many are left, with the event's own ticketing page to buy them; optionally only events matching words. Read-only: it reads nothing about buyers, and tickets are bought and paid for on that page, not here. Use it when the customer asks about tickets, prices, dates or how to buy. |

## Changes

- **0.91.0** (3 December 2026): A show or conference names its contact option Contact the organiser.
- **0.90.0** (3 December 2026): Restaurants: a Make a reservation button that opens your OpenTable or other booking page, your own form, or BizPlug's reservation form.
- **0.89.0** (3 December 2026): Appointments in pictures: med spas, gyms, salons, clinics and every business that takes appointments can show each treatment, class or service with its own photo.
- **0.88.0** (3 December 2026): A menu of dishes to read: a hotel's room service menu, or a restaurant's menu without ordering, with photos. And your own photos on your local picks and area guide.
- **0.87.0** (3 December 2026): The Grand Hotel layout now styles every screen of your card, not only the menu: your guide, rooms, calendar and forms.
- **0.86.0** (3 December 2026): Your guide in pictures: a photo on an entry is shown as a picture card, and each section can open with its own photo.
- **0.85.0** (3 December 2026): A picture for each button of your menu, set on the Look tab, and the Pictures layout that shows every button as its photo.
- **0.84.0** (2 December 2026): Events: Who should I meet, Add to calendar on every session with your event's time zone, and, with your msg2ai account, meeting requests to exhibitors and attendees and My calendar.
- **0.83.0** (2 December 2026): A hotel's plug-in names its contact option Contact the concierge.
- **0.82.0** (2 December 2026): Turkish as a card language, next to the fourteen languages a card could already offer besides English.
- **0.81.0** (2 December 2026): Pickup orders and stays by the night can be finished with your business on WhatsApp, set up by you: through your msg2ai assistant with your own API key, or as a message to your own number.
- **0.80.0** (1 December 2026): A plug-in that reads its rooms or homes from a property management system (PMS) names that system when it says where the open nights and the signed price come from.
- **0.79.0** (1 December 2026): Your plug-in's tools and menu in your industry's own words: reservations for shops, tickets for parks and museums, consultations for law and tax firms, service visits for trades, and more.
- **0.78.0** (1 December 2026): Your plug-in's tools and menu in your industry's own words: date holds for venues, consultations for wedding services, quotes from a licensed agent for insurance, fees for crypto services, plans for telecoms.
- **0.77.0** (1 December 2026): Your rooms or homes, open nights and prices straight from your booking system, through a partner integration you connect.
- **0.76.0** (30 November 2026): The industry-wide plug-ins support every card language, for businesses that offer it.
- **0.75.0** (30 November 2026): Notices at the top of your card (a closing date, a new shop opening) that a customer can close, and your own footer under the menu: a line of text, links and a picture.
- **0.74.0** (30 November 2026): Your WhatsApp survey in the chat: a customer asks for it with their own number and agrees, and your WA Surveys account sends it to their WhatsApp.
- **0.73.0** (30 November 2026): Reviews for restaurants: customers rate their visit or order from 1 to 5 stars and leave a review, sent to the restaurant's own channels.
- **0.72.0** (30 November 2026): A ranked shortlist for a startup list: the startups ranked against an investor's thesis and priorities, with why, and first messages to several founders at once.
- **0.71.0** (30 November 2026): Long lists page by page: a member or club list shows 15 at a time with Show more, and each can link its Instagram.
- **0.70.0** (29 November 2026): Your own tables: customers find, add, change and delete records in your Supabase or Convex database, each only their own.
- **0.69.0** (29 November 2026): Your own words for your list: an industry can call its members clubs, associations or whatever they are.
- **0.67.0** (29 November 2026): Check before sending: a request is sent only after the customer has seen their details and said yes.
- **0.66.0** (28 November 2026): A question sent from the card to the chat scrolls the chat to it, and the card says the answer is below it.
- **0.65.0** (28 November 2026): The concierge speaks your industry's words: a marina's picks and its berths, not a host's and homes.
- **0.64.0** (28 November 2026): Industry forms: request forms your industry gives every business, such as a warranty claim, sent to your own inbox.
- **0.63.0** (28 November 2026): Industry words: an industry's menu speaks its own language, with its own titles and rules.
- **0.62.0** (28 November 2026): Collections: searchable lists an industry defines, such as climbing routes or recipes, each with its own data file and card screen.
- **0.61.0** (28 November 2026): Vacation rentals: the booking screen speaks of homes and the host, not rooms and the hotel.
- **0.60.0** (27 November 2026): A plug-in can offer Claude a shorter list of tools than ChatGPT, at the same address.
- **0.59.0** (27 November 2026): My registration: attendees can add their LinkedIn profile, which, with their agreement, is looked up and sent to your CRM.
- **0.58.0** (27 November 2026): Events: attendees can open and correct their own registration from the card, after a code sent to their email.
- **0.57.0** (27 November 2026): Events: on a computer, a speaker or an agenda session opens in a panel beside the list, with its details, as exhibitors already do.
- **0.56.0** (26 November 2026): Events: connect your Humanitix account, and your plug-in shows your upcoming Humanitix events and tickets with the page to buy them.
- **0.55.0** (26 November 2026): Events with Ticket Tailor: a Tickets button in the card, with each event's tickets and a Buy tickets button.
- **0.54.0** (26 November 2026): Events: connect your Ticket Tailor box office, and your plug-in shows your upcoming events and tickets with the link to buy them.
- **0.53.0** (25 November 2026): Tool descriptions say only what each tool does; how to use them is in the plug-in's instructions, as Claude's connector directory asks.
- **0.52.0** (25 November 2026): Every tool's title is also in its annotations, as Claude's connector directory asks.
- **0.51.0** (25 November 2026): Vacation rentals: name your local picks yourself, such as "Harrison's Suggestions", in place of Explore the area.
- **0.50.0** (25 November 2026): Tour operators and DMCs: trips day by day in the card, with a picture per day, each day opening on its flights, hotels and activities by the hour; My trip by code; and a proposal's price breakdown.
- **0.49.0** (25 November 2026): Ask ChatGPT from the card without losing it: the question is answered in the chat, the card floats beside the answer on a computer, and the menu opens full screen.
- **0.48.0** (25 November 2026): Vacation rentals: a concierge in the card. The host's local picks, an area guide with events on the guest's dates, a house guide, Which home fits, Plan my stay with the price for the dates, and Continue on WhatsApp.
- **0.47.0** (24 November 2026): Direct offers in the card: Price for your dates, the host's offer as a screen, and Book & pay on the host's own website.
- **0.46.0** (24 November 2026): Direct offers: a rental or hotel whose own website publishes signed offers by the Vacation Rental Protocol is quoted from its site, with the exact total, the terms and its own booking link.
- **0.45.0** (23 November 2026): Member, exhibitor and sponsor lists as a grid of tiles with logo, name and category.
- **0.44.0** (23 November 2026): A Featured row above the events calendar: the events you pick, as large cards to swipe through.
- **0.43.0** (23 November 2026): On a computer, an event, a member or an exhibitor opens in a panel beside its list, with its links and Ask for more.
- **0.42.0** (23 November 2026): An events calendar: events with fixed dates, month by month, with categories, search and each event's own links.
- **0.41.0** (23 November 2026): Book on WhatsApp for more than hotel nights: bookings by the day or for one date, and activities next to rooms.
- **0.40.0** (22 November 2026): Checkout for AI agents: an agent acting for a customer can take them to your own checkout, where the customer approves and pays.
- **0.39.0** (22 November 2026): More card languages: Hindi, Spanish, French, Bengali, Portuguese, Russian, Indonesian, Urdu, German, Italian and Dutch, next to Arabic, Korean and Japanese.
- **0.38.0** (22 November 2026): Card languages: the card can be switched to Arabic, Korean or Japanese, with the business's own translations of its data.
- **0.37.0** (21 November 2026): Delivery fees: an order plug-in adds the business's published delivery fee to a delivery order's total and checkout.
- **0.36.0** (21 November 2026): Your forms come first: when a customer wants to do what one of your forms is for, the assistant opens that form instead of sending you a request.
- **0.35.0** (21 November 2026): YouTube videos play inside the card: tap a video in Social media and it plays there, with YouTube Shorts shown upright.
- **0.34.0** (21 November 2026): Agent mode: other companies' AI agents can use your plug-in without a card, and must show the customer a preview before a request is sent.
- **0.33.0** (21 November 2026): Your own forms: build short forms in the portal, and customers fill them in on your card or ask the assistant to.
- **0.32.0** (20 November 2026): Forms: your own forms in Google Forms, Microsoft Forms, Typeform, Jotform, Tally and other tools, offered at the right moment and opened with what the customer already said filled in.
- **0.31.0** (20 November 2026): Menu layouts: choose how your card's menu is organised, from the Ask bar, App and Story layouts or one from the open-source layout directory.
- **0.30.0** (20 November 2026): Social media on the card: the business's latest posts with their pictures, from its feeds and the posts it pins, and where to follow it.
- **0.29.0** (20 November 2026): The booking calendar for car rental, tickets, desks and venues, with prices that change by day.
- **0.28.0** (20 November 2026): Event guides: exhibitor and sponsor logos, and a More about panel for each company with Ask ChatGPT for more.
- **0.27.0** (20 November 2026): Hotels: a booking screen with a calendar of free nights, adults, children and rooms, room cards with nightly prices, the hotel's policies, and a booking button on each room.
- **0.26.0** (20 November 2026): Member details: each member's address, LinkedIn page and a More about panel, with Ask ChatGPT for more.
- **0.25.0** (20 November 2026): Showcase: the business's logo on its card, member logos, and committees, the newsletter, and news and events on their own screens.
- **0.24.0** (20 November 2026): Password sign-in: parts of a plug-in that only the people on the business's own list can use, after they sign in with an email and password.
- **0.23.0** (20 November 2026): The card also shows in Claude: the menu, the forms and the results are drawn there as they are in ChatGPT.
- **0.22.0** (20 November 2026): Coworking & Offices: Book a tour and Day pass at the business's own locations, continued with the business's WhatsApp assistant when it has one.
- **0.21.0** (20 November 2026): Card banner: a business's own wide picture at the top of its card's menu. Member messages: on a member list, the card drafts a first message to a member, sent from the person's own email or WhatsApp.
- **0.20.0** (19 November 2026): Send from the account menu: a record's screen can open the customer's own mail app or WhatsApp with a text from it filled in, such as a follow-up draft.
- **0.19.0** (19 November 2026): Account menu: the account tools of a business's own server get buttons in the card, with a form or a list for each, so signed-in customers tap instead of typing.
- **0.18.0** (19 November 2026): Event guide: an Events & Conferences plug-in for a show or conference answers with its agenda, speakers, exhibitors and sponsors, and sends exhibiting, sponsoring and visiting enquiries.
- **0.17.0** (19 November 2026): Account tools: a business that runs its own MCP server can offer its tools in its plug-in, so signed-in customers work in their own account from ChatGPT.
- **0.16.0** (19 November 2026): Customer sign-in with Clerk: a business that runs its own Clerk application can make its plug-in answer only its signed-in customers or members.
- **0.15.0** (18 November 2026): Software & SaaS plug-ins get a menu made for software (Features, Pricing, Help & guides, Support, Book a demo), and every business's plug-in describes only the business to ChatGPT.
- **0.14.0** (18 November 2026): A business's plug-in shows its full name in ChatGPT, the business's name with what it is, and its own logo as the plug-in's icon.
- **0.13.0** (18 November 2026): A pay step in the card after a request with checkout: the total, a Pay now button to the business's own checkout page, and an I've paid button that checks the payment.
- **0.12.0** (17 November 2026): Coworking & Offices: a business can publish its member businesses, so people can find a member by name, kind of business or what they need or offer, and contact it directly.
- **0.11.0** (17 November 2026): Every tool states whether it only reads, whether its action can be taken back and whether it reaches outside the business's own data, as ChatGPT's plug-in directory requires.
- **0.10.0** (17 November 2026): The plug-in introduces itself to ChatGPT and other clients with a description and a website, and BizPlug's industry-wide plug-ins with the BizPlug logo, privacy policy, terms and support contact.
- **0.9.0** (16 November 2026): Checkout on the business's own Stripe or Checkout.com account, when it has connected one: customers pay for an order or booking right after the request, and the status check asks the provider whether it was paid.
- **0.8.0** (16 November 2026): Clear answers on how to pay: the business's own payment page when it has one, offered whenever a customer asks, and payment never taken in the chat.
- **0.7.0** (16 November 2026): The business's own buttons (WhatsApp, booking, directions, reviews, social media) on the menu card and next to availability, with presses counted for the business.
- **0.6.0** (16 November 2026): Buttons to the business's own pages, when it has saved them in the portal: a payment page after a sent request, and its booking page, directions and review page with its contact details.
- **0.5.0** (16 November 2026): A WhatsApp button to the business's own number, with its contact details and after a sent request, when the business has saved its number in the portal.
- **0.4.0** (16 November 2026): Browsing by tapping in the card: quick options on each form, search and category filters on a list, an item or option on its own screen with Back, the business's published questions and answers, and choosing the business on an industry-wide plug-in.
- **0.3.0** (16 November 2026): Results show inside the card (prices, availability, open times, estimates and statuses), and a request can be sent straight from a result.
- **0.2.0** (16 November 2026): A menu card in ChatGPT, with a button and a short form for each thing a customer can do.
- **0.1.0** (15 November 2026): The plug-in's tools for the industry, answers from the business's own information, and a text menu of what it can do.

A business's own plug-in stays on the version it was published with until the business upgrades it.

## Files

- `plugin.json`: name, description, starter prompts and review test cases
- `mcp.json`: the plug-in's MCP server URL
- `data/`: the datasets a business provides, with CSV templates and instructions

Generated from the BizPlug website's data files. Do not edit by hand.
