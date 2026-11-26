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
         var rows = reader (message.day).prepare ('SELECT * FROM (' + message.query + ') LIMIT ? OFFSET ?').all (message.limit, message.skip);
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
   dbs [day] = new sqlite.DatabaseSync (Path.join (DATA, day + '.sqlite'));
   dbs [day].exec ('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
   dbs [day].exec ('CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY, t TEXT NOT NULL, tags TEXT NOT NULL, fields TEXT NOT NULL, raw TEXT NOT NULL)');
   return dbs [day];
}

// *** READER THREADS ***

// One reader thread per core, started on this process's first search. Each runs one day's query at a time (see READER THREAD at the top).
var pool = {threads: [], queue: []};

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
      thread.worker.postMessage ({day: thread.job.day, query: thread.job.query, limit: thread.job.limit, skip: thread.job.skip});
   });
}

// Searches days (newest first) in parallel, but assembles rows strictly in day order, so results and `next` match a sequential scan.
// Returns a cancel function: queued days are dropped, and days already running are killed if `kill` is true (client went away).
var search = function (days, query, limit, startDay, offset, done) {
   if (! pool.threads.length) dale.go (dale.times (os.availableParallelism ()), function (n) {spawn (n - 1)});

   var results = [], jobs = [], dispatched = 0, walked = 0, rows = [], next, finished = false;
   var skipFor = function (day) {return day === startDay ? offset : 0};

   var finish = function (error) {
      if (finished) return;
      cancel (false);
      done (error, rows, next);
   }

   var cancel = function (kill) {
      finished = true;
      dale.go (jobs, function (job) {job.cancelled = true});
      pool.queue = dale.fil (pool.queue, undefined, function (job) {if (! job.cancelled) return job});
      if (kill) dale.go (pool.threads, function (thread) {
         if (thread.job && thread.job.cancelled) thread.worker.terminate ();
      });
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
         var job = {day: days [k], query: query, limit: limit + 1, skip: skipFor (days [k]), cb: function (error, found) {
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
      var entries = [];
      dale.go (type (rq.body) === 'array' ? rq.body : [rq.body], function (entry) {
         if (type (entry) !== 'string') return entries.push (denull (entry));
         dale.go (entry.split ('\n'), function (line) {
            if (line.trim ()) entries.push (line);
         });
      });
      if (entries.length === 0) return reply (rs, 400, {error: 'No entries'});

      var invalid = dale.stopNot (entries, undefined, function (entry, k) {
         if (type (entry) !== 'string' && (type (entry) !== 'object' || ! fourdata (entry))) return k;
      });
      if (invalid !== undefined) return reply (rs, 400, {error: 'Invalid entry', index: invalid});

      var days = {};
      dale.go (entries, function (entry) {
         entry = parseEntry (entry);
         var day = entry.t.slice (0, 10);
         (days [day] = days [day] || []).push (entry);
      });

      dale.go (days, function (entries, day) {
         var insert = db (day).prepare ('INSERT INTO log (t, tags, fields, raw) VALUES (?, ?, ?, ?)');
         db (day).exec ('BEGIN');
         dale.go (entries, function (entry) {
            insert.run (entry.t, JSON.stringify (entry.tags), JSON.stringify (entry.fields), entry.raw);
         });
         db (day).exec ('COMMIT');
      });

      reply (rs, 200, {count: entries.length});
   }],

   ['get', '/log', function (rq, rs) {
      var params = rq.data.query || {};
      var query = params.query;
      if (type (query) !== 'string' || query.length === 0 || query.length > 8192) return reply (rs, 400, {error: 'query must be a SQL string of up to 8192 characters'});

      var limit = params.limit === undefined ? 100 : Number (params.limit);
      if (! Number.isInteger (limit) || limit < 1 || limit > 1000) return reply (rs, 400, {error: 'limit must be an integer between 1 and 1000'});
      var offset = params.offset === undefined ? 0 : Number (params.offset);
      if (! Number.isInteger (offset) || offset < 0) return reply (rs, 400, {error: 'offset must be a non-negative integer'});
      if (params.day !== undefined && ! /^\d{4}-\d{2}-\d{2}$/.test (params.day)) return reply (rs, 400, {error: 'day must be YYYY-MM-DD'});

      var days = dale.fil (fs.readdirSync (DATA).sort ().reverse (), undefined, function (file) {
         var day = (file.match (/^(\d{4}-\d{2}-\d{2})\.sqlite$/) || []) [1];
         if (day && (params.day === undefined || day <= params.day)) return day;
      });

      var cancel = search (days, query, limit, params.day, offset, function (error, rows, next) {
         if (error) return reply (rs, 400, {error: error});
         reply (rs, 200, {rows: rows, next: next});
      });

      // If the client goes away (e.g. it cancelled because the query changed), drop the search, killing any day queries still running.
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

cicek.apres = function (rs) {
   clog ({
      priority: rs.log.code >= 500 ? 'critical' : (rs.log >= 400 ? 'important' : undefined),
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

var server = cicek.listen ({port: CONFIG.port}, dale.go (routes, function (route) {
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
