# Destek

One place for logs, metrics, events and queues.

## Try it (browser version)

https://altocode--code.app.hivibey.com/f/destek/destek.html

## Why destek?

Applications usually store data in two main ways: files and databases. In addition, there's a third class of application data, usually treated with less care and thought, which are logs, metrics, events and queues. This data is generated when the application is running, and is essential to detect and fix issues of all kinds. Some of this third class data also needs to warn humans (or agents) when they happen, so they can go take a look.

To illustrate what destek can do, let's take ten typical uses of third class data in a web application:

1. Log requests and responses: method, path, user id, response code, time spent responding.
2. Log application errors. If the error is bad, notify someone.
3. Log login/signup failures, to detect attacks.
4. Log deploys, service starts and shutdowns.
5. Collect system logs from the server (updates, security logs).
6. Hold a queue of long-running background processes.
7. Every minute, check that the service is healthy and has enough CPU, memory and disk. If not, notify someone.
8. Count signups and payments. If there are none in the last N hours, notify someone.
9. Log each successful backup. If no backup has been completed in the last N hours, notify someone.
10. Create aggregates of historical information, to delete irrelevant detail.

Destek is concerned with this "third class" data. There is already a vast amount of tooling for working with it. Destek intends to be a simpler and more useful tool than the alternatives based on the following ten simplifications:

1. **Log == time + tags + fields**: a log is just an entry with time, tags, and fields + values, plus the original log.
2. **Logs == metrics**: a metric can just be a log with one or more number fields. Metrics can then be considered as logs. Conversely, logs can be counted as metrics.
3. **Stock metric == flow metric**: a stock metric (e.g. bytes used) can be represented as the sum of a flow metric (e.g. bytes increase/decrease) over time.
4. **Queue == logs**: following certain conventions, the picking up of a queue item, and its finishing (or erroring) can be represented with a stream of logs.
5. **Events == logs + time**: an event ("something happened") can be expressed with the appearance of a log. If we add time (cron), we can represent the presence (or absence) of a log as something that happened.
6. **Actions == sequence of calls**: when an event happens, we can fire a sequence: a series of calls that can either 1) perform SQL queries; 2) send HTTP calls. This covers notifications, and it can even log who was notified and when (as logs).
7. **A minimal query language that translates to pure SQL**: simple searches are done with a couple conventions you can learn in a minute. In the background, these are transformed into pure SQL. Complex queries can be written in SQL directly. Log filters can be used to get specific metrics. And the operators are independent and can compose.
8. **Put it on the web**: destek is a minimal web server that listens through HTTP. Its UI is a simple web application that runs in any browser. You can post data to it through curl.
9. **Use sqlite**: destek's logs live in sqlite files, one per day. They are very fast to query, extremely portable, and trivial to rotate (i.e. delete after N days).
10. **Config as files**: all your destek configuration lives as a couple of plain files, one for auth tokens, another one to store your sequences and common queries.

Let's now see how each of the ten typical use cases could work in destek:

1. Log requests and responses: the application server makes a background call to destek for every request/response.
   Slowest endpoints today: `@p95h:ms @group:path @last:1`
2. Log application errors: same as #1.
   Errors per hour, by function: `level=error @counth @group:fn`
3. Log login/signup failures: same as #1.
   Failed logins per hour: `path:login code=401 @counth`
4. Log deploys, service starts and shutdowns: same as #1, except that deploys can be reported by whatever CI/script is deploying.
   What happened last week: `tag:deploy,start,stop @lastd:7`
5. Periodically send system log files to destek through curl calls. Destek can automatically deduplicate them.
   Failed SSH logins per hour: `sshd "Failed password" @counth`
6. Use destek's queue HTTP endpoints to work with queues.
7. Set up a destek sequence that makes HTTP calls to your service every minute, with your service reporting health and CPU/memory/disk usage.
   Peak CPU per hour today: `tag:health @maxh:cpu @last:1`
8. Set up a destek sequence that periodically checks for the absence of signups and payments, expressed as a count over logs.
   The count it checks: `tag:signup,payment @lasth:6`
9. Same as #8, but for backups. The script or service that performs backups simply needs to send a log to destek when a backup has been done (or failed).
   Failed backups this week: `tag:backup @not ok=true @lastd:7`
10. Set up a destek sequence that periodically aggregates data into a single log that gets added to destek, and that then deletes the old disaggregated data.
   The aggregate it stores: `tag:nginx @countd:code @lastd:1`

### What about performance and portability?

Destek is portable and performant, because it's just a thin layer on top of sqlite. Destek logs are stored as sqlite files, one per day, which has two main advantages:

1. Data is stored as files. They can simply be copied from place to place, or deleted after a certain period.
2. They can be queried very quickly (roughly, 1 second per GB of data).

### Without a server

`destek.html` is destek running entirely in your browser, for quick log analysis: open it (straight from disk works, or use the hosted version at https://altocode--code.app.hivibey.com/f/destek/destek.html), click `+ add` to load log files, and query them. Nothing is uploaded anywhere: the logs live in memory, in SQLite compiled to WebAssembly, and go away when you close the tab. It loads SQLite and its libraries from a CDN (pinned to their versions and checked against their hashes), so it only needs `client.js` beside it and a connection to open; your logs never leave the browser.

It runs the same client, query language and log parsing as the server, but on a single thread, so it suits files of up to a few hundred MB.

### Query language

Terms are combined with AND. Any term can be mixed with any other. Most combinations make sense.

1. Literal terms:

A. `word`: any log that matches `word`.
B. `word some`: any log that matches `word` and `some`.
C. `request`: any log that matches `request` or `REQUEST` or `Request`. All-lowercase matches any case; any uppercase letter makes it case-sensitive.

2. Field & tag matching:

A. `tag:value`: a tag contains the value. Tags also take `=`, quotes and commas, like fields.
B. `field:value`: a field contains the value. Use dots for nested fields (`cpu.cores`) and numbers for array elements, counting from 1 (`disks.1.free`).
C. `field=value` or `field:"value"`: exact match, case-sensitive. `field="50"` matches both the number 50 and the text "50". Also works with `true` and `null`.
D. `field:a,b`: any of the values (also with `=`). `a,,b` or `"a,b"` is the literal value `a,b`.
E. `@has:FIELD`: the log has the field, even if its value is null.
F. `@show:FIELD,...`: show only those fields, in that order (nested ones too: `@show:cpu.cores`). Time and tags are always shown.

3. Numeric comparisons: `field>N`, `field>=N`, `field<N`, `field<=N`: compare as numbers when N is a number, as text otherwise (or when quoted: `ms>"100"`).

4. Logical:

A. `@not TERM`: negate the next term.
B. `A @or B`: OR the terms on either side.

5. Time:

A. `@last:N`: only the last N days. `@lasty`, `@lastM`, `@lastd`, `@lasth`, `@lastm` and `@lasts` count in other units.
B. `@from:N`, `@to:N`: from N days ago, up to N days ago. They take the same units as `@last`: `@fromd:7 @tod:3`.

6. Sorting:

A. `@sort:FIELD`: largest values of the field first, ties newest first. Logs without the field go last.
B. `@sortr:FIELD`: the reverse: smallest values first, ties oldest first. Logs without the field still go last.
C. `@old`: oldest first. Same as `@sortr` without a field (`@sort` without a field is the default order, so it does nothing).

7. Context:

A. `@ctx:N`: N neighboring logs on each side of each match.
B. `@page:N`: Nth page of results.

8. Graphs (every operator is daily but can take the same units as `@last`)

A. `@count` and `@count:FIELD`
B. `@sum:FIELD`, `@avg:FIELD`, `@min:FIELD`, `@max:FIELD`
C. `@pN:FIELD` (percentile, e.g. `@p95:ms`)
D. `@values` and `@values:FIELD`: distinct values. With a field, the distinct values of that field; without one, the distinct field names (top-level keys) in the matching logs, with how many logs have each, which is a quick way to see what fields your logs have.

E. `@group:FIELD`: with any graph operator, creates one series per value of the field. `@group:FIELD,FIELD,...` creates one series per combination of values, labelled `a · b`; a missing field shows as `(none)`.

9. Raw SQL: a query starting with `SELECT` or `WITH` runs as raw SQL.

All operators, alphabetically:

- `@avg:FIELD`: average of the field, as a graph (8).
- `@count`, `@count:FIELD`: how many logs, or how many per value of the field, as a graph (8).
- `@ctx:N`: N neighboring logs on each side of each match (7).
- `@from:N`: only logs from N days ago or later; takes units like `@last` (5).
- `@group:FIELD,...`: one series per value of the field, or per combination of values with several fields, with any graph operator (8).
- `@has:FIELD`: the log has the field, even if its value is null (2).
- `@last:N`: only the last N days; `@lasty`, `@lastM`, `@lastd`, `@lasth`, `@lastm`, `@lasts` count in other units (5).
- `@max:FIELD`: maximum of the field, as a graph (8).
- `@min:FIELD`: minimum of the field, as a graph (8).
- `@not TERM`: negate the next term (4).
- `@old`: oldest first, same as `@sortr` (6).
- `A @or B`: OR the terms on either side (4).
- `@page:N`: Nth page of results (7).
- `@pN:FIELD`: Nth percentile of the field, as a graph, e.g. `@p95:ms` (8).
- `@show:FIELD,...`: show only those fields, in that order (2).
- `@sort:FIELD`: largest values of the field first (6).
- `@sortr:FIELD`: smallest values of the field first; `@sortr` alone is `@old` (6).
- `@sum:FIELD`: sum of the field, as a graph (8).
- `@to:N`: only logs from N days ago or earlier; takes units like `@last` (5).
- `@values`, `@values:FIELD`: the distinct field names (top-level keys) of matching logs, or the distinct values of the field, as a graph (8).

And the symbols:

- `:` contains, `=` exact match (2).
- `,` any of the values, with `:` or `=` (2).
- `,,`: a literal comma inside a value: `field:a,,b` contains `a,b` (2).
- `>`, `>=`, `<`, `<=`: numeric comparisons (3).
- `"..."`: quotes symbols, so they're taken literally. `"status:500"` and `"@old"` search for that text, `"hello there"` keeps the space, `field:"a,b"` is the single value `a,b`, and `ms>"100"` compares as text. A quoted value after `:` is also an exact match (2).

### Examples

- `tag:nginx code>=500 @lasth:1`: server errors in the last hour.
- `tag:nginx code=404,410 @show:path,ip`: missing pages, and who asked for them.
- `timeout @ctx:5`: every timeout, with the 5 logs before and after it.
- `tag:api @not @has:user`: API requests without a user.
- `tag:deploy @fromd:14 @tod:7`: deploys from the week before last.
- `@values:ip @last:1`: how many distinct IPs showed up today, and which ones.

Filters and graphs combine: the graph is drawn over the logs that match.

- `path:login code=401 @counth`: failed logins per hour.
- `tag:nginx @count:code @last:7`: responses per status code, per day, over the last week.
- `tag:nginx code>=500 @counth @group:path`: server errors per hour, stacked by path.
- `tag:nginx @counth @group:path,code`: requests per hour, stacked by path and status code.
- `fn:checkout ms>1000 @countd @last:30`: slow checkouts per day, over the last month.
- `tag:nginx path:/api @sumd:bytes`: bytes served by the API per day.
- `tag:api @not @has:user @avgh:ms`: average response time per hour of requests without a user.
- `@p95h:ms @group:fn @last:1`: 95th percentile of `ms` per hour, one line per `fn`, over the last day.

## Sequence

sequence ...
trigger <cron|log>

multiple triggers

TODO:
- sequence
   - on log vs cron; allow two crons to map to one sequence (like oninput/onchange firing something)
   - http call
   - sql call
   - system call
- saved query
- queue
- explain that logs are deduplicated, expected to have dates or distinguishing features.
- enrich logs on the POST (with tags or fields)
- autodecode .tar.gz files
- auth
   - localhost bind by default, tokens
   - symmetric encryption for when https is not available? use the token (shared secret? the problem is the browser loading the code over http)
- docker + installation instructions

IDEAS:
- hash on top and bottom for deduplication? even with dates. I'm not convinced of filtering out all duplicates.
- cluster mode: desteks that can read each other, also replicate data.

## License

Vibey is written by [Altocode](https://altocode.nl) and released into the public domain.
