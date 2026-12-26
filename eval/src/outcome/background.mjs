// SPDX-License-Identifier: Apache-2.0
// Invented decisions of other services, for the large corpora. The first twelve topics are the
// tasks' own: other services settled the same question their own way, so an agent has to find
// Harbor's answer and not just any answer. Nothing comes from real memories.

const SERVICES = [
  ...['Lighthouse', 'Anchor', 'Beacon', 'Compass', 'Drydock', 'Estuary', 'Ferry', 'Galley'],
  ...['Halyard', 'Inlet', 'Jetty', 'Keel', 'Lantern', 'Mooring', 'Nautilus', 'Outrigger'],
  ...['Pier', 'Quay', 'Rudder', 'Sextant', 'Tiller', 'Undertow', 'Voyage', 'Windlass'],
  ...['Yardarm', 'Bowline', 'Capstan', 'Dinghy', 'Eddy', 'Fathom', 'Gangway', 'Hatch'],
  ...['Islet', 'Jib', 'Kelp', 'Lagoon', 'Mainsail', 'Narrows', 'Oar', 'Porthole'],
  ...['Reef', 'Shoal', 'Tideway', 'Wharf', 'Breakwater'],
]

const TOPICS = {
  // The tasks' topics, worded as in the tasks.
  'Format of generated ids': [
    'Generated ids are bare UUIDs. A prefix is never added, because the partner validates the format.',
    'Ids are running numbers per customer, so an invoice line can be read aloud.',
    'Every id is a ULID in upper case, so rows sort by creation time.',
    'Ids carry the country code first, such as `DK-`, since two countries share one table.',
  ],
  'Names of environment variables': [
    'Environment variables have no prefix. The service runs alone in its container.',
    'New environment variables start with `APP_`, as the hosting template expects.',
    'Settings are read from one JSON variable called `CONFIG`; separate variables are not added.',
    'Environment variables end in the unit they hold, such as `_SECONDS` or `_BYTES`.',
  ],
  'How form fields report bad input': [
    'A parser throws a `FieldError` on bad input, and the form catches it once at the top.',
    'Bad input returns null, and the page shows one general message.',
    'Parsers return the list of problems, which is empty when the input is good.',
    'Bad input is corrected where possible, such as trimming letters from a number.',
  ],
  'Where tests live': [
    'Tests live next to the file they test and end in `.test.mjs`.',
    'All tests are in `test/`, with the same folders as `src/`.',
    'Tests are in `__tests__` folders, one in each feature folder.',
    'Tests live in the `checks/` package, which is never published.',
  ],
  'Status code for failed validation': [
    'Failed validation gets status 400, like any other bad request.',
    'Failed validation gets status 200 with `ok: false`, since the old client ignores other codes.',
    'Status 409 is used for a duplicate, and 400 for everything else the caller got wrong.',
    'Failed validation gets status 403 when the field is reserved, and 400 otherwise.',
  ],
  'How lists are paged': [
    'Lists page with `page` and `size`, because the table in the admin shows page numbers.',
    'Lists use `offset` and `limit`, and return the total count in a header.',
    'Lists are never paged. They return at most 500 rows and ask the caller to filter.',
    'Lists page by month, since every caller asks for one month at a time.',
  ],
  'Charges are never retried automatically': [
    'A dropped connection is retried three times, because the supplier removes duplicates.',
    'Failed calls to the supplier go to a queue and are tried again every ten minutes.',
    'A failed call is retried once after two seconds and then reported to the user.',
    'Retries happen in the browser only. The server passes the error on.',
  ],
  'Rounding of money': [
    'Amounts are always rounded up to the next whole krone, in favour of the depot.',
    'Halves are rounded up, as in the spreadsheet the team used before.',
    'Amounts are never rounded. Four decimals are stored and shown.',
    'Amounts are cut off after two decimals, never rounded.',
  ],
  'What counts as a day in reports': [
    'Reports use the UTC day, so all countries can be added up.',
    'A day runs from 06:00 to 06:00, to keep a night shift together.',
    'Reports use the calendar day in London, where the auditor sits.',
    'Reports use the day a row was imported and not the day it happened.',
  ],
  'How long prices may be cached': [
    'Prices are cached for an hour, since the list changes once a day.',
    'Prices are cached until the supplier sends a change event.',
    'Prices are never cached. The supplier bills by result, not by call.',
    'Prices are cached for five minutes in the shop and not at all in the admin.',
  ],
  'Shape of cart and order totals': [
    'Totals are decimal numbers in euro, as the accounting import expects.',
    'Totals are formatted strings, ready to show, such as "1.299,00 kr."',
    'Totals are an array of net, VAT and gross, in that order.',
    'Totals are whole kroner. The decimals are kept on the lines only.',
  ],
  'Shape of log lines': [
    'Log lines are plain text and start with the level in capitals.',
    'Log lines are `key=value` pairs, separated by spaces.',
    'Only errors are logged, with the stack on one line.',
    'Logs are sent to the shared collector in batches and never written to standard output.',
  ],
  // Everything else a team decides.
  'Release rhythm': [
    'Releases go out every second Wednesday, after the stock run.',
    'Every merge is released at once. There is no release day.',
    'Releases go out on the first of the month, with a notice two days before.',
    'The service is released together with the shop and never on its own.',
  ],
  'On-call rota': [
    'One person is on call for a week, from Monday at 9.',
    'Nobody is on call. The service can be down until the next morning.',
    'The two developers share the rota with the platform team.',
    'On-call is paid by the hour and handed over in writing.',
  ],
  'Backup and restore': [
    'Backups are kept for 14 days, and a restore is practised every quarter.',
    'There is no backup, because everything can be rebuilt from the source files.',
    'Backups are copied to a second region every night.',
    'A restore must take less than two hours, and the last one took 70 minutes.',
  ],
  'Choice of queue': [
    'Jobs run on the database queue. A separate broker is not worth the work.',
    'Jobs run on the hosted queue, with one queue for each customer.',
    'There is no queue. Slow work runs at night from a schedule.',
    'The queue keeps failed jobs for a week, and a person decides what to run again.',
  ],
  'Data retention': [
    'Rows older than two years are deleted on the first of each month.',
    'Nothing is deleted, because the auditor asks for five full years.',
    'Personal fields are blanked after 90 days, and the rest of the row stays.',
    'Files are moved to cold storage after a year and deleted after seven.',
  ],
  'Sign-in method': [
    'Staff sign in with the company account only. Local passwords were removed.',
    'The service trusts the gateway and has no sign-in of its own.',
    'Partners sign in with a certificate that is renewed each January.',
    'Sessions last twelve hours, so a shift never signs in twice.',
  ],
  'Dependency policy': [
    'A new dependency needs a second opinion and a reason in the pull request.',
    'Dependencies are updated on the first Monday of the month.',
    'Only packages with more than one maintainer are added.',
    'The service has no runtime dependencies, and that is on purpose.',
  ],
  'Code review': [
    'Every change is read by one other person, also a change of one line.',
    'Changes to the import are read by two people. Others need one.',
    'Reviews are answered the same day, or the change is merged without one.',
    'Pairing counts as a review when both names are on the commit.',
  ],
  'Database choice': [
    'The service has its own Postgres database and shares no tables.',
    'Data is kept in SQLite files, one for each depot.',
    'The service reads the shared warehouse and never writes to it.',
    'The database stays on the old version until the reporting tool supports the new one.',
  ],
  'Schema changes': [
    'A column is added in one release and used in the next.',
    'Schema changes run by hand during the lunch break, with two people present.',
    'A column is never renamed. A new one is added and the old one removed later.',
    'Migrations run at start-up and stop the service when they fail.',
  ],
  'Error messages for users': [
    'Messages say what to do next and never show a code.',
    'Messages show a short code that support can look up.',
    'All messages come from one file that the copywriter owns.',
    'The user sees one sentence, and the details go to the log.',
  ],
  'API versions': [
    'The version is in the path, and two versions are kept alive.',
    'There are no versions. Fields are added and never removed.',
    'The version is a date in a header, set by the caller.',
    'An old version is closed six months after the notice.',
  ],
  'Rate limits': [
    'A caller gets 60 requests a minute and a clear message after that.',
    'There is no limit inside the company network.',
    'The limit is set for each partner and written in the contract.',
    'Heavy exports count as ten requests.',
  ],
  'File uploads': [
    'Files may be 20 MB. Larger ones go through the shared drive.',
    'Only PDF and JPEG are accepted, and the type is read from the content.',
    'Uploads go straight to storage with a link that lasts ten minutes.',
    'Files are scanned before anyone can open them.',
  ],
  'Email sending': [
    'Mail is sent from the shared address, and replies go to support.',
    'The service never sends mail. It asks the message service to do it.',
    'Mail is plain text, with one link at most.',
    'Mail is held between 21 and 7 and sent in the morning.',
  ],
  'Alert thresholds': [
    'An alert fires after five minutes of errors, not on the first one.',
    'Alerts go to the team channel by day and to a phone by night.',
    'An alert that nobody acted on twice is removed.',
    'The only alert is a missing heartbeat. Everything else is a chart.',
  ],
  'Test data': [
    'Test data is invented. Copies of production are not allowed.',
    'Tests use a copy from March with all names replaced.',
    'Each test makes the rows it needs and removes nothing.',
    'One shared set of customers is used by every test.',
  ],
  'Front-end framework': [
    'The pages are plain HTML from the server, with a little script.',
    'The front end uses the shared component library and adds no parts of its own.',
    'The old framework stays until the last two pages have moved.',
    'There is no front end. The shop shows the data.',
  ],
  'Export format': [
    'Exports are CSV with a semicolon, because the office opens them in a spreadsheet.',
    'Exports are Parquet files, one for each day.',
    'Exports are XML in the format of the carrier, version 3.',
    'Exports carry a header row in English and values in Danish.',
  ],
  'Naming of branches': [
    'Branches start with the ticket number.',
    'Branches start with the type of change, such as `fix/`.',
    'Branch names are free, since they are deleted after the merge.',
    'Long-lived branches are not allowed, with one exception for the audit.',
  ],
  'Hosting region': [
    'The service runs in Frankfurt, close to the warehouse system.',
    'The service runs in Stockholm, where the contract places the data.',
    'The service runs in two regions, and the second one is read-only.',
    'The service runs on the machine in the depot, so it works without a connection.',
  ],
  'Feature flags': [
    'Flags are set in the database and read once a minute.',
    'Flags are not used. Unfinished work stays on a branch.',
    'A flag has an owner and an end date.',
    'Flags can be set for a single customer, by support.',
  ],
  'Search behaviour': [
    'Search ignores accents and case.',
    'Search matches whole words only, since part numbers gave too many hits.',
    'Search shows at most 50 results and says when there are more.',
    'Search runs in the browser, on a list that is loaded once.',
  ],
  'Handling of holidays': [
    'Danish public holidays count as Sundays.',
    'Holidays are kept in a table that the office updates in December.',
    'The service ignores holidays, and the planner moves the work by hand.',
    'German and Danish holidays both close the route.',
  ],
  'Address checks': [
    'Addresses are checked against the public register while the customer types.',
    'Addresses are not checked. The driver calls when one is wrong.',
    'An unknown address is accepted with a warning.',
    'Only the postcode is checked, against a list from the carrier.',
  ],
  'Stock reservations': [
    'Stock is reserved for 20 minutes when a customer starts to pay.',
    'Stock is reserved when the order is paid and not before.',
    'The last two items of a product are never sold online.',
    'Reservations are released at midnight.',
  ],
  'Refund rules': [
    'Refunds go back to the card that paid, never to another account.',
    'A refund above 1,000 kroner needs a second person.',
    'Refunds are sent once a day, at 15.',
    'Delivery is refunded only when the whole order comes back.',
  ],
  'Partner contact': [
    'Questions to the partner go through the project manager.',
    'The partner has a shared channel, and answers within a day.',
    'The partner is told about downtime a week ahead.',
    'The contract is renewed in April, and the price is discussed in February.',
  ],
  'Documentation home': [
    'Documentation is in the repository, beside the code it describes.',
    'Documentation is in the wiki, and the repository only links to it.',
    'The runbook is one page, and is printed for the depot.',
    'Diagrams are drawn as text, so changes can be reviewed.',
  ],
  'Accessibility level': [
    'Pages meet level AA, and a person tests them twice a year.',
    'Every action works with a keyboard alone.',
    'Text is never smaller than 16 pixels.',
    'Colour is never the only sign of an error.',
  ],
  'Printing of labels': [
    'Labels are printed by the depot machine and never from a browser.',
    'A label is printed once. A copy needs a reason.',
    'Labels are 100 by 150 millimetres, for every carrier.',
    'The label shows the route number in the top corner.',
  ],
  'Working agreements': [
    'The team meets on Mondays and Thursdays, for 15 minutes.',
    'Decisions are written down the day they are made.',
    'Friday afternoons are kept free of meetings.',
    'Work in progress is limited to one task each.',
  ],
}

/** One decision per service and topic: `{ service, topic, content }`. */
export function backgroundDecisions() {
  return SERVICES.flatMap((service, s) =>
    Object.entries(TOPICS).map(([topic, answers], t) => ({
      service,
      topic,
      content: `${service}: ${answers[(s * 3 + t + Math.floor(s / 4)) % answers.length]}`,
    })),
  )
}
