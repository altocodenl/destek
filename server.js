// *** READER THREAD ***

// server.js also runs as the reader threads for GET /log (see spawn below): each runs one day's query at a time, keeping recently used day connections open.
// Threads stop here, before the config, the cluster and the server below.

var {isMainThread, parentPort, workerData, Worker} = require ('worker_threads');

if (! isMainThread) {
   var Path   = require ('path');
   var sqlite = require ('node:sqlite');

   var MAX_OPEN = 64;

   // Map keeps insertion order, so the first entry is always the least recently used.
   var readers = new Map ();

   var reader = function (day) {
      var r = readers.get (day);
      if (r) {
         readers.delete (day);
         readers.set (day, r);
         return r;
      }
      r = new sqlite.DatabaseSync (':memory:');
      try {
         r.exec ("ATTACH DATABASE '" + Path.join (workerData.DATA, day + '.sqlite') + "' AS d");
         // Memory-mapped reads avoid a pread syscall per page: ~3.5x faster scans, and they keep scaling across threads (pread contends in the kernel).
         r.exec ('PRAGMA d.mmap_size = 268435456');
         r.exec ("CREATE TEMP VIEW logs AS SELECT '" + day + "' AS day, * FROM d.log");
         r.exec ('PRAGMA query_only = ON');
      }
      catch (error) {
         r.close ();
         throw error;
      }
      readers.set (day, r);
      if (readers.size > MAX_OPEN) {
         var oldest = readers.keys ().next ().value;
         readers.get (oldest).close ();
         readers.delete (oldest);
      }
      return r;
   }

   parentPort.on ('message', function (message) {
      if (message.close) {
         readers.forEach (function (r) {
            try {r.close ()} catch (error) {}
         });
         readers.clear ();
         return parentPort.postMessage ({closed: true});
      }
      try {
         // A count job only returns how many rows the query has in that day: [{n}].
         if (message.count) return parentPort.postMessage ({rows: reader (message.day).prepare ('SELECT COUNT (*) AS n FROM (' + message.query + ')').all ()});
         var rows = reader (message.day).prepare ('SELECT * FROM (' + message.query + ') LIMIT ? OFFSET ?').all (message.limit, message.skip);
         // raw is dropped here unless asked for, so it isn't copied to the main thread or sent to the client.
         if (! message.raw) rows.forEach (function (row) {delete row.raw});
         parentPort.postMessage ({rows: rows});
      }
      catch (error) {
         parentPort.postMessage ({error: error.message});
      }
   });

   return;
}

// *** CONFIG ***

var fs = require ('fs');
var cell = require ('./cell.js');

var CONFIG = cell.textToJS (fs.readFileSync ('config.4tx', 'utf8'));

// *** LIBRARIES ***

var cluster = require ('cluster');
var crypto  = require ('crypto');
var os      = require ('os');
var Path    = require ('path');
var sqlite  = require ('node:sqlite');

var dale   = require ('dale');
var teishi = require ('teishi');
var lith   = require ('lith');
var cicek  = require ('cicek');

var {inc, type} = teishi;

// *** HELPERS ***

var now = function () {
   return new Date ().toISOString ();
}

var ansi = function (types, text) {
   var colors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
   var prefix = dale.go (types, function (type) {
      if (type === 'bold') return '\u001b[1m';
      if (inc (colors, type)) return '\u001b[3' + colors.indexOf (type) + 'm';
      if (inc (colors, type.replace (/^i/, ''))) return '\u001b[4' + colors.indexOf (type) + 'm';
   }).join ('');
   // Apply the color to each line, so that it will be respected by docker logging
   return prefix + text.split ('\n').join ('\n' + prefix) + '\u001b[0m';
}

var clog = function () {
   if (arguments.length > 1 || type (arguments [0]) !== 'object') var log = {args: teishi.copy (arguments)};
   else var log = arguments [0];

   log = {t: now (), from: cicek.isMaster ? 'main' : ('worker' + cluster.worker.id), ... log};
   var color = [];
   if (log.priority === 'important') color.push ('yellow');
   else if (log.priority === 'critical') color.push ('red', 'bold');
   else if (log.type === 'Request') color.push ('cyan');
   else if (log.type === 'Response') color.push ('green');
   else if (log.type === 'Command request') color.push ('magenta');
   else if (log.type === 'Command response') color.push ('magenta', 'bold');

   console.log (ansi (color, cell.JSToText (log)) + '\n\n');
}

// Token users carry their secret in their id, so logs show 'token' instead.
var logUser = function (user, fallback) {
   if (! user) return fallback;
   return user.token ? 'token' : user.id;
}

var reply = function () {
   var args = arguments;
   var [rs, code, body, headers, contentType] = dale.go (dale.times (5, arguments [0].writable === undefined ? 1 : 0), function (k) {
      return args [k];
   });

   if (rs.headersSent || rs.writableEnded || rs.destroyed || (rs.connection && rs.connection.writable === false)) {
      return clog ({priority: 'important', type: 'Interrupted response', rqId: rs.log.id, method: rs.request.method, path: rs.request.url, ip: rs.log.origin, userId: logUser (rs.request.user, 'anonymous')});
   }

   return cicek.reply (rs, code, body, headers, contentType);
}

var formatError = function (error) {
   if (! (error instanceof Error)) return error;
   return {error: error.name, message: error.message, stack: error.stack.split ('\n')};
}

var fourdata = function (value) {
   if (inc (['integer', 'float', 'string'], type (value))) return true;
   if (! inc (['array', 'object'], type (value))) return false;
   return dale.stop (value, false, fourdata) !== false;
}

// fourdata has no null or booleans, so incoming null becomes 'null' and true/false become 'true'/'false'.
var denull = function (value) {
   if (value === null || type (value) === 'boolean') return String (value);
   if (type (value) === 'array')  return dale.go (value, denull);
   if (type (value) === 'object') return dale.obj (value, function (v, k) {return [k, denull (v)]});
   return value;
}

var validTags = function (tags) {
   if (type (tags) !== 'array' || new Set (tags).size !== tags.length) return false;
   return dale.stop (tags, false, function (tag) {
      return inc (['integer', 'float', 'string'], type (tag));
   }) !== false;
}

var nginx = /^(\S+) \S+ (\S+) \[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{4})\] "([^"]*)" (\d{3}) (\d+|-) "([^"]*)" "([^"]*)"/;

var isoDate = /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?/;

var toISO = function (text) {
   var date = new Date (text);
   return isNaN (date) ? undefined : date.toISOString ();
}

var dash = function (value) {
   return value === '-' ? undefined : value;
}

var parseLine = function (line) {
   if (line.trim () [0] === '{') {
      try {
         var json = denull (JSON.parse (line));
         if (type (json) === 'object' && fourdata (json)) return {... parseEntry (json), raw: line};
      }
      catch (error) {}
   }
   var match = line.match (nginx);
   if (match) {
      var request = match [8].match (/^(\S+) (\S+) (\S+)$/);
      return {
         t: toISO (match [3] + ' ' + match [4] + ' ' + match [5] + ' ' + match [6] + ' ' + match [7]) || now (),
         tags: ['nginx'],
         fields: {
            bytes: match [10] === '-' ? undefined : Number (match [10]),
            code: Number (match [9]),
            ip: match [1],
            method: request ? request [1] : undefined,
            path: request ? request [2] : undefined,
            protocol: request ? request [3] : undefined,
            referer: dash (match [11]),
            request: request ? undefined : match [8],
            ua: dash (match [12]),
            user: dash (match [2]),
         },
         raw: line
      };
   }
   match = line.match (isoDate);
   return {t: (match && toISO (match [1] + 'T' + match [2] + (match [3] || 'Z'))) || now (), tags: [], fields: {}, raw: line};
}

var parseEntry = function (entry) {
   if (type (entry) === 'string') return parseLine (entry);
   var t = now (), tags = [], fields = {... entry};
   if (type (entry.t) === 'string' && ! isNaN (new Date (entry.t))) {
      t = new Date (entry.t).toISOString ();
      delete fields.t;
   }
   if (validTags (entry.tags)) {
      tags = entry.tags;
      delete fields.tags;
   }
   return {t: t, tags: tags, fields: fields, raw: JSON.stringify (entry)};
}

// *** DB ***

var DATA = CONFIG.dataDir;
fs.mkdirSync (DATA, {recursive: true});

var dbs = {};

var db = function (day) {
   if (dbs [day]) return dbs [day];
   dbs [day] = new sqlite.DatabaseSync (Path.join (DATA, day + '.sqlite'), {timeout: 5000});
   dbs [day].exec ('PRAGMA journal_mode = WAL');
   dbs [day].exec ('PRAGMA synchronous = NORMAL');
   dbs [day].exec ('CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY, t TEXT NOT NULL, tags TEXT NOT NULL, fields TEXT NOT NULL, raw TEXT NOT NULL)');
   return dbs [day];
}

// Entries posted as text lines are deduplicated on raw against every line stored before, across all days.
// seen.sqlite keeps a 16-byte hash of each such line and the day it was stored in. Once that day's file is deleted (rotation), the hash stops counting, so the line can be stored again.
// The file name doesn't match YYYY-MM-DD.sqlite, so searches never see it.
var seenDb;

var seen = function () {
   if (seenDb) return seenDb;
   seenDb = new sqlite.DatabaseSync (Path.join (DATA, 'seen.sqlite'), {timeout: 5000});
   seenDb.exec ('PRAGMA journal_mode = WAL');
   seenDb.exec ('PRAGMA synchronous = NORMAL');
   seenDb.exec ('CREATE TABLE IF NOT EXISTS seen (hash BLOB PRIMARY KEY, day TEXT NOT NULL) WITHOUT ROWID');
   return seenDb;
}

var rollback = function (db) {
   try {db.exec ('ROLLBACK')} catch (error) {}
}

// Stores parsed entries, skipping those marked `dedup` whose raw is already stored. Returns {count, duplicates}.
// seen is write-locked (BEGIN IMMEDIATE) for the whole batch, so two posts (even from different cluster workers) can't both store the same line.
// seen commits last: if a day fails, the batch's hashes roll back with it. A crash between the commits can only let a line be stored twice later, never lose one.
var store = function (entries) {
   var s = seen (), days = {}, exists = {}, duplicates = 0;
   var lookup = s.prepare ('SELECT day FROM seen WHERE hash = ?');
   var mark   = s.prepare ('INSERT OR REPLACE INTO seen (hash, day) VALUES (?, ?)');
   s.exec ('BEGIN IMMEDIATE');
   try {
      dale.go (entries, function (entry) {
         var day = entry.t.slice (0, 10);
         if (entry.dedup) {
            var hash = crypto.createHash ('sha256').update (entry.raw).digest ().subarray (0, 16);
            var found = lookup.get (hash);
            if (found) {
               // A day in this batch counts as existing even if its file isn't created yet.
               if (! days [found.day] && exists [found.day] === undefined) exists [found.day] = fs.existsSync (Path.join (DATA, found.day + '.sqlite'));
               if (days [found.day] || exists [found.day]) return duplicates++;
            }
            mark.run (hash, day);
         }
         (days [day] = days [day] || []).push (entry);
      });
      dale.go (days, function (entries, day) {
         var insert = db (day).prepare ('INSERT INTO log (t, tags, fields, raw) VALUES (?, ?, ?, ?)');
         db (day).exec ('BEGIN');
         try {
            dale.go (entries, function (entry) {
               insert.run (entry.t, JSON.stringify (entry.tags), JSON.stringify (entry.fields), entry.raw);
            });
            db (day).exec ('COMMIT');
         }
         catch (error) {
            rollback (db (day));
            throw error;
         }
      });
      s.exec ('COMMIT');
   }
   catch (error) {
      rollback (s);
      throw error;
   }
   return {count: entries.length - duplicates, duplicates: duplicates};
}

var lines = function (text) {
   return dale.fil (text.split (/\r?\n/), undefined, function (line) {
      if (line.trim ()) return line;
   });
}

// POST /log with a body that isn't JSON: lines are parsed and stored chunk by chunk as they arrive, so the body is never held in memory whole and logs are searchable while the upload runs (e.g. `tail -f app.log | curl -T - localhost:5454/log`).
// It goes as far as it can: whatever was stored stays stored, if the client goes away or a write fails. A partial last line from a client that went away is dropped.
var streamLog = function (rq, rs) {
   var tail = '', count = 0, duplicates = 0, failed = false, readError;

   var flush = function (text) {
      if (failed) return;
      var entries = dale.go (lines (text), function (line) {
         return {... parseLine (line), dedup: true};
      });
      if (! entries.length) return;
      try {
         var result = store (entries);
         count += result.count;
         duplicates += result.duplicates;
      }
      catch (error) {
         failed = true;
         clog ({priority: 'critical', type: 'Log stream write error', error: formatError (error), rqId: rs.log.id, count: count, duplicates: duplicates});
         // The rest of the body is still read (and ignored) so the reply can get through.
         reply (rs, 500, {error: 'Internal server error', count: count, duplicates: duplicates});
      }
   }

   rq.setEncoding ('utf8');
   rq.on ('data', function (chunk) {
      var text = tail + chunk, cut = text.lastIndexOf ('\n');
      tail = text.slice (cut + 1);
      if (cut !== -1) flush (text.slice (0, cut));
   });
   rq.on ('end', function () {
      flush (tail);
      if (failed) return;
      if (count === 0 && duplicates === 0) return reply (rs, 400, {error: 'No entries'});
      reply (rs, 200, {count: count, duplicates: duplicates});
   });
   rq.on ('close', function () {
      if (! rq.complete) clog ({priority: 'important', type: 'Interrupted log stream', rqId: rs.log.id, count: count, duplicates: duplicates, error: formatError (readError), partial: tail.length ? tail : undefined});
   });
   // A read error (e.g. `aborted`) is always followed by close, which logs it.
   rq.on ('error', function (error) {
      readError = error;
   });
}

// *** READER THREADS ***

// One reader thread per core, started on this process's first search. Each runs one day's query at a time (see READER THREAD at the top).
// Threads are stopped after IDLE_MS without work, and started again by the next search.
var pool = {threads: [], queue: []};

var IDLE_MS = 30000, idleTimer;

var stopWhenIdle = function () {
   clearTimeout (idleTimer);
   if (pool.queue.length || dale.stop (pool.threads, true, function (thread) {return !! thread.job}) === true) return;
   idleTimer = setTimeout (function () {
      // Emptying pool.threads first means the exit handler won't respawn these threads, and the next search starts a fresh pool.
      var threads = pool.threads;
      pool.threads = [];
      dale.go (threads, function (thread) {
         // Close the connections inside the thread first, so SQLite can clean up -wal/-shm files, then end the thread.
         thread.onClosed = function () {thread.worker.terminate ()};
         thread.worker.postMessage ({close: true});
      });
   }, IDLE_MS);
}

var spawn = function (index) {
   var thread = {worker: new Worker (__filename, {workerData: {DATA: DATA}}), job: undefined};
   thread.worker.on ('message', function (message) {
      if (message.closed) return thread.onClosed && thread.onClosed ();
      var job = thread.job;
      thread.job = undefined;
      if (job && ! job.cancelled) job.cb (message.error, message.rows);
      pump ();
   });
   thread.worker.on ('error', function (error) {
      clog ({priority: 'critical', type: 'Reader thread error', error: formatError (error)});
   });
   // Threads exit when terminated (search cancelled mid-query) or on a crash: hand back the job and replace the thread.
   thread.worker.on ('exit', function () {
      if (exiting || pool.threads [index] !== thread) return;
      var job = thread.job;
      if (job && ! job.cancelled) job.cb ('Reader thread exited');
      spawn (index);
      pump ();
   });
   pool.threads [index] = thread;
}

var pump = function () {
   dale.go (pool.threads, function (thread) {
      if (thread.job || ! pool.queue.length) return;
      thread.job = pool.queue.shift ();
      thread.worker.postMessage ({day: thread.job.day, query: thread.job.query, limit: thread.job.limit, skip: thread.job.skip, raw: thread.job.raw, count: thread.job.count});
   });
   stopWhenIdle ();
}

var startPool = function () {
   if (! pool.threads.length) dale.go (dale.times (os.availableParallelism ()), function (n) {spawn (n - 1)});
}

// Cancels jobs: queued ones are dropped, and running ones are killed if `kill` is true (client went away).
var drop = function (jobs, kill) {
   dale.go (jobs, function (job) {job.cancelled = true});
   pool.queue = dale.fil (pool.queue, undefined, function (job) {if (! job.cancelled) return job});
   if (kill) dale.go (pool.threads, function (thread) {
      if (thread.job && thread.job.cancelled) thread.worker.terminate ();
   });
}

// Searches days (in the order given) in parallel, but assembles rows strictly in that order, so results and `next` match a sequential scan.
// Returns a cancel function: queued days are dropped, and days already running are killed if `kill` is true (client went away).
var search = function (days, query, limit, startDay, offset, raw, done) {
   startPool ();

   var results = [], jobs = [], dispatched = 0, walked = 0, rows = [], next, finished = false;
   var skipFor = function (day) {return day === startDay ? offset : 0};

   var finish = function (error) {
      if (finished) return;
      cancel (false);
      done (error, rows, next);
   }

   var cancel = function (kill) {
      finished = true;
      drop (jobs, kill);
   }

   var advance = function () {
      if (finished) return;
      while (walked < days.length && results [walked] !== undefined) {
         var result = results [walked], day = days [walked], need = limit - rows.length;
         if (result.error) return finish (result.error);
         rows = rows.concat (result.rows.slice (0, need));
         if (result.rows.length > need) {
            next = {day: day, offset: skipFor (day) + need};
            return finish ();
         }
         if (rows.length === limit && days [walked + 1]) {
            next = {day: days [walked + 1], offset: 0};
            return finish ();
         }
         walked++;
      }
      if (walked === days.length) return finish ();
      // Days in flight start at 1 and double with each day walked, up to one per thread: queries satisfied by the newest day don't pay for scanning older ones.
      var window = Math.min (pool.threads.length, Math.pow (2, walked));
      while (dispatched < days.length && dispatched - walked < window) (function (k) {
         var job = {day: days [k], query: query, limit: limit + 1, skip: skipFor (days [k]), raw: raw, cb: function (error, found) {
            results [k] = error ? {error: error} : {rows: found};
            advance ();
         }};
         jobs.push (job);
         pool.queue.push (job);
      }) (dispatched++);
      pump ();
   }

   advance ();
   return cancel;
}

// Counts the rows of query over every day, in parallel: unlike search, it can't stop early, so it reads the whole window.
// Returns a cancel function, like search.
var count = function (days, query, done) {
   if (! days.length) return done (null, 0), function () {};
   startPool ();
   var total = 0, left = days.length, finished = false;
   var jobs = dale.go (days, function (day) {
      return {day: day, query: query, count: true, cb: function (error, rows) {
         if (finished) return;
         if (error) return cancel (false), done (error);
         total += rows [0].n;
         if (--left === 0) finished = true, done (null, total);
      }};
   });
   var cancel = function (kill) {
      finished = true;
      drop (jobs, kill);
   }
   pool.queue = pool.queue.concat (jobs);
   pump ();
   return cancel;
}

// SQLite's order for the values a sort key can take (json_extract gives NULL, a number or text): NULL, then numbers, then text.
var compare = function (a, b) {
   var rank = function (v) {return v === null || v === undefined ? 0 : (type (v) === 'string' ? 2 : 1)};
   if (rank (a) !== rank (b)) return rank (a) - rank (b);
   return a < b ? -1 : (a > b ? 1 : 0);
}

// For @sort: the top `limit` rows by their `sort` column over every day. Each day returns its own top rows (already sorted by its query), and they're merged here, because the largest values can be on any day.
// So unlike search, it reads every day in the window. Logs without the field go last; ties go by time, in the same direction. `next` is true when there are more rows: pages go by skip, not by day.
var sorted = function (days, query, limit, raw, desc, done) {
   if (! days.length) return done (null, []), function () {};
   startPool ();
   var rows = [], left = days.length, finished = false;
   var jobs = dale.go (days, function (day) {
      return {day: day, query: query, limit: limit + 1, skip: 0, raw: raw, cb: function (error, found) {
         if (finished) return;
         if (error) return cancel (false), done (error);
         rows = rows.concat (found);
         if (--left) return;
         finished = true;
         var sign = desc ? -1 : 1;
         rows.sort (function (a, b) {
            if ((a.sort === null) !== (b.sort === null)) return a.sort === null ? 1 : -1;
            return sign * (compare (a.sort, b.sort) || compare (a.t, b.t) || a.id - b.id);
         });
         var next = rows.length > limit || undefined;
         rows = rows.slice (0, limit);
         // The sort key is in fields already; it was only selected so the days could be merged.
         dale.go (rows, function (row) {delete row.sort});
         done (null, rows, next);
      }};
   });
   var cancel = function (kill) {
      finished = true;
      drop (jobs, kill);
   }
   pool.queue = pool.queue.concat (jobs);
   pump ();
   return cancel;
}

// Checks the parameters shared by /log and /log/count and lists the days to read, in order: {error} or {query, days}.
// Days go newest first, or oldest first with old=true. `day` (from a previous page's `next`) is where to resume, so the days before it in that order are skipped.
// `from` and `to` skip the days before and after them altogether (the query itself still filters by time within the first and last day).
var logParams = function (params) {
   var query = params.query;
   if (type (query) !== 'string' || query.length === 0 || query.length > 8192) return {error: 'query must be a SQL string of up to 8192 characters'};
   if (params.day !== undefined && ! /^\d{4}-\d{2}-\d{2}$/.test (params.day)) return {error: 'day must be YYYY-MM-DD'};
   if (params.from !== undefined && ! /^\d{4}-\d{2}-\d{2}$/.test (params.from)) return {error: 'from must be YYYY-MM-DD'};
   if (params.to !== undefined && ! /^\d{4}-\d{2}-\d{2}$/.test (params.to)) return {error: 'to must be YYYY-MM-DD'};
   var old = params.old === 'true';
   var files = fs.readdirSync (DATA).sort ();
   return {query: query, days: dale.fil (old ? files : files.reverse (), undefined, function (file) {
      var day = (file.match (/^(\d{4}-\d{2}-\d{2})\.sqlite$/) || []) [1];
      if (! day || (params.from !== undefined && day < params.from) || (params.to !== undefined && day > params.to)) return;
      if (params.day === undefined || (old ? day >= params.day : day <= params.day)) return day;
   })};
}

// *** ROUTES ***
var routes = [
   ['get', '/', reply, lith.g ([
      ['!DOCTYPE HTML'],
      ['html', [
         ['head', [
            ['meta', {name: 'viewport', content: 'width=device-width,initial-scale=1'}],
            ['meta', {charset: 'utf-8'}],
            ['title', 'destek'],
            ['link', {rel: 'stylesheet', href: 'assets/tachyons/css/tachyons.min.css'}],
         ]],
         ['body', [
            ['script', {src: 'assets/gotob/gotoB.min.js'}],
            ['script', {src: 'assets/chart.js/dist/chart.umd.js'}],
            ['script', {src: 'client.js'}],
         ]]
      ]]
   ])],
   ['get', '/assets/*', function (rq, rs) {
      if (/\.\./.test (rq.url)) return reply (rs, 400, 'No dots (..) allowed');
      cicek.file (rq, rs, rq.url.replace (/^\/assets\//, ''), ['node_modules']);
   }],
   ['get', '/client.js', cicek.file],

   ['post', '/log', function (rq, rs) {
      if (rq.streaming) return streamLog (rq, rs);

      // JSON body: one entry or an array of them. Strings in it are text lines, and are deduplicated like streamed lines.
      var entries = [];
      dale.go (type (rq.body) === 'array' ? rq.body : [rq.body], function (entry) {
         if (type (entry) !== 'string') return entries.push (denull (entry));
         dale.go (lines (entry), function (line) {
            entries.push (line);
         });
      });
      if (entries.length === 0) return reply (rs, 400, {error: 'No entries'});

      var invalid = dale.stopNot (entries, undefined, function (entry, k) {
         if (type (entry) !== 'string' && (type (entry) !== 'object' || ! fourdata (entry))) return k;
      });
      if (invalid !== undefined) return reply (rs, 400, {error: 'Invalid entry', index: invalid});

      reply (rs, 200, store (dale.go (entries, function (entry) {
         return {... parseEntry (entry), dedup: type (entry) === 'string'};
      })));
   }],

   ['get', '/log', function (rq, rs) {
      var params = rq.data.query || {};
      var w = logParams (params);
      if (w.error) return reply (rs, 400, {error: w.error});

      var limit = params.limit === undefined ? 100 : Number (params.limit);
      if (! Number.isInteger (limit) || limit < 1 || limit > 1000) return reply (rs, 400, {error: 'limit must be an integer between 1 and 1000'});
      var offset = params.offset === undefined ? 0 : Number (params.offset);
      if (! Number.isInteger (offset) || offset < 0) return reply (rs, 400, {error: 'offset must be a non-negative integer'});
      // skip drops that many rows first (for @page:N), so the search collects skip + limit rows and returns the last `limit` of them.
      var skip = params.skip === undefined ? 0 : Number (params.skip);
      if (! Number.isInteger (skip) || skip < 0 || skip > 100000) return reply (rs, 400, {error: 'skip must be an integer between 0 and 100000'});
      // Rows come without raw unless raw=1: it's usually the largest column and the client only shows it on request.
      var raw = params.raw === '1';
      // sort=desc or sort=asc (from @sort:field): the query selects a `sort` column and orders by it, and the days are merged by it.
      if (params.sort !== undefined && params.sort !== 'asc' && params.sort !== 'desc') return reply (rs, 400, {error: 'sort must be asc or desc'});

      var reply200 = function (error, rows, next) {
         if (error) return reply (rs, 400, {error: error});
         reply (rs, 200, {rows: rows.slice (skip), next: next});
      }
      var cancel = params.sort
         ? sorted (w.days, w.query, skip + limit, raw, params.sort === 'desc', reply200)
         : search (w.days, w.query, skip + limit, params.day, offset, raw, reply200);

      // If the client goes away (e.g. it cancelled because the query changed), drop the search, killing any day queries still running.
      rs.on ('close', function () {
         if (! rs.writableEnded) cancel (true);
      });
   }],

   // How many rows a query has over the whole window (same query, from and to as /log). The client asks for it separately, after the first page, so the results don't wait for it.
   ['get', '/log/count', function (rq, rs) {
      var w = logParams (rq.data.query || {});
      if (w.error) return reply (rs, 400, {error: w.error});
      var cancel = count (w.days, w.query, function (error, total) {
         if (error) return reply (rs, 400, {error: error});
         reply (rs, 200, {total: total});
      });
      rs.on ('close', function () {
         if (! rs.writableEnded) cancel (true);
      });
   }],
]

// *** SERVER ***

var exiting;

dale.go (['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2', 'SIGPIPE', 'SIGALRM'], function (signal) {
   process.on (signal, function () {
      clog ({type: 'Signal received', priority: 'important', signal: signal});
      if (inc (['SIGTERM', 'SIGINT'], signal)) {
         exiting = true;
         // Close cached databases so SQLite checkpoints the WAL and removes the -wal/-shm files.
         // Reader threads close their connections first: SQLite only cleans up when the last connection to a file closes.
         var closeWriters = function () {
            dale.go (dbs, function (db) {
               try {db.close ()} catch (error) {}
            });
            if (seenDb) try {seenDb.close ()} catch (error) {}
            process.exit (0);
         }
         var pending = pool.threads.length;
         if (! pending) return closeWriters ();
         setTimeout (closeWriters, 2000);
         dale.go (pool.threads, function (thread) {
            thread.onClosed = function () {
               if (--pending === 0) closeWriters ();
            }
            thread.worker.postMessage ({close: true});
         });
      }
   });
});

cicek.cluster (undefined, function (worker, code, signal) {
   if (exiting) return;
   cluster.fork ().on ('message', function (message) {
      cicek.log (JSON.parse (message), true);
   });
});

var fatal = function (type, error) {
   if (exiting) return;
   clog ({type: type, priority: 'critical', ... error});
   process.exit (1);
}

process.on ('uncaughtException', function (error, origin) {
   fatal ('Uncaught exception', {error: formatError (error), origin});
});

process.on ('unhandledRejection', function (error) {
   fatal ('Uncaught promise rejection', {error: formatError (error)});
});

cicek.log = function (log) {
   if (log [0] === 'error') {
      if (exiting && inc (['worker died', 'worker error'], log [1])) return;
      return clog ({priority: 'critical', type: log [1], error: log.slice (2)});
   }
   if (log [0] === 'start') return clog ({priority: 'important', type: 'Server start', port: log [3]});
   // We ignore `request`, `requestContent` and `response`
}

// Replaces cicek.Avant, which decodes the whole URL and then parses the query string out of the decoded URL, decoding query values twice ('%25403%25' arrives as '@3%') and letting encoded '&', '=', '+', '#' and '?' act as delimiters.
// Here we split the raw URL first: the path is decoded once with decodeURIComponent and the query string is decoded once by querystring.parse.
var querystring = require ('querystring');

cicek.avant = function (request, response, routes) {
   response.request = request;

   request.data   = {};
   request.method = request.method.toLowerCase ();
   request.origin = request.headers ['x-forwarded-for'] || request.connection.remoteAddress;

   response.log = {
      startTime:      teishi.time (),
      id:             cicek.pseudorandom (),
      origin:         request.origin,
      method:         request.method,
      url:            request.url,
      requestHeaders: request.headers,
      data:           request.data
   }

   var raw = request.url.replace (/#.*/, ''), qmark = raw.indexOf ('?');
   try {
      var path = decodeURIComponent (qmark === -1 ? raw : raw.slice (0, qmark));
      // Kept as cicek had it (the whole URL, decoded once) for anything that reads rq.rawurl or the logs.
      var decoded = decodeURIComponent (request.url);
   }
   catch (error) {
      return cicek.reply (response, 400, 'Invalid URL: ' + request.url);
   }

   response.log.url = request.url = path;
   if (qmark !== -1) {
      request.data.query = querystring.parse (raw.slice (qmark + 1));
      response.log.rawurl = request.rawurl = decoded;
   }

   if (request.headers.cookie) request.data.cookie = cicek.cookie.read (request.headers.cookie);

   cicek.log (['request', response.log]);

   cicek.router (request, response, routes);
}

// POST /log bodies that aren't JSON are left unread for streamLog, instead of cicek buffering them whole.
// That includes form-encoded bodies (curl's default for -d and --data-binary), since log lines are never really forms.
var fork = cicek.fork;

cicek.fork = function (request, response, route) {
   if (request.method !== 'post' || request.url !== '/log' || /application\/json/i.test (request.headers ['content-type'] || '')) return fork (request, response, route);
   request.streaming = true;
   route [2] (request, response);
}

cicek.apres = function (rs) {
   clog ({
      priority: rs.log.code >= 500 ? 'critical' : (rs.log.code >= 400 ? 'important' : undefined),
      type: 'Response',
      rqId: rs.log.id,
      method: rs.log.method,
      path: rs.log.url,
      code: rs.log.code,
      ms: Date.now () - rs.log.startTime,
      ip: rs.log.origin,
      length: {
         rq: rs.log.requestBody === undefined || rs.log.requestBody === '' ? 0 : JSON.stringify (rs.log.requestBody).length,
         rs: rs.log.responseBody === undefined ? 0 : (type (rs.log.responseBody) !== 'integer' ? JSON.stringify (rs.log.responseBody).length : rs.log.responseBody)
      },
      userId: ! CONFIG.cloud ? undefined : (rs.request.user ? rs.request.user.id : 'anonymous')
   });
   cicek.Apres (rs);
}

// Only reachable from this machine, unless the config sets `host` (e.g. `host 0.0.0.0` to listen on every interface).
var server = cicek.listen ({port: CONFIG.port, host: CONFIG.host || '127.0.0.1'}, dale.go (routes, function (route) {
   var fn = route [2];
   route [2] = async function (rq, rs) {
      try {
         await fn.apply (fn, [rq, rs].concat (route.slice (3)));
      }
      catch (error) {
         clog ({priority: 'critical', type: 'Internal route error', error: formatError (error), rqId: rs.log.id});
         reply (rs, 500, {error: 'Internal server error'});
      }
   }
   return route;
}));

// Node cuts off requests that take over 5 minutes to arrive by default, which would kill long-running log streams. headersTimeout still guards against slow headers.
if (server) server.requestTimeout = 0;
