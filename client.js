// *** SETUP ***

var B = window.B;

var type = teishi.type, inc = teishi.inc, style = lith.css.style, clog = console.log;

// *** HELPERS ***

var ago = function (date) {
   var ms = teishi.time () - new Date (date).getTime ();
   if (ms < 0) return '';
   if (ms < 1000) return 'now';
   if (ms < 60 * 1000) return Math.round (ms / 1000) + 's ago';
   if (ms < 60 * 60 * 1000) return Math.floor (ms / (60 * 1000)) + 'm ago';
   if (ms < 24 * 60 * 60 * 1000) return Math.floor (ms / (60 * 60 * 1000)) + 'h ago';
   if (ms < 30 * 24 * 60 * 60 * 1000) return Math.floor (ms / (24 * 60 * 60 * 1000)) + 'd ago';
   if (ms < 12 * 30 * 24 * 60 * 60 * 1000) return Math.floor (ms / (30 * 24 * 60 * 60 * 1000)) + 'mo ago';
   return Math.floor (ms / (365 * 24 * 60 * 60 * 1000)) + 'y ago';
}

var quote = function (text) {
   return "'" + text.replace (/'/g, "''") + "'";
}

// A field name as a JSON path into fields: dots reach into nested objects, so `cpu.cores` is `$."cpu"."cores"`.
// A number counts array elements from 1, so `disks.1.free` is `$."disks"[0]."free"`. An object key like "1" can't be reached by name.
var jsonPath = function (field) {
   return quote ('$' + dale.go (field.split ('.'), function (key) {
      return /^[1-9]\d*$/.test (key) ? '[' + (Number (key) - 1) + ']' : '."' + key + '"';
   }).join (''));
}

// Splits the value of `field:a,b` into the values it matches. A comma inside quotes, or a doubled comma (`a,,b`), is a literal comma.
// Each value comes with whether it was quoted whole (`"a"`), which makes it an exact match. Empty values are dropped, except `""`.
var splitValues = function (text) {
   var values = [''], inQuotes = false;
   for (var k = 0; k < text.length; k++) {
      var char = text [k];
      if (char === '"') inQuotes = ! inQuotes;
      if (char === ',' && ! inQuotes) {
         if (text [k + 1] === ',') k++;
         else {
            values.push ('');
            continue;
         }
      }
      values [values.length - 1] += char;
   }
   return dale.fil (values, undefined, function (value) {
      var quoted = /^"[^"]*"$/.test (value);
      value = value.replace (/"/g, '');
      if (quoted || value !== '') return {value: value, exact: quoted};
   });
}

// Turns one search term into a SQL condition:
// - `word` or `"two words"`: the raw log contains it.
// - `field:value` or `tag:value`: the field (or a tag) contains the value. `field:"value"` and `field=value` match the whole value exactly, and case-sensitively.
//   `field="50"` matches both the number 50 and the text "50"; `flag=true` and `field=null` match JSON true and null.
// - `field:a,b` (also with `=` and quotes): any of the values. `a,,b` is the value `a,b`.
// - `field>N`, `field>=N`, `field<N`, `field<=N`: compares numbers when N is a number, text otherwise (`path>"/api"` always compares as text).
// - `@has:field`: the log has the field (even if its value is null).
var toCondition = function (term) {
   var match = term.match (/^@has:([\w.-]+)$/);
   if (match) return 'json_type (fields, ' + jsonPath (match [1]) + ') IS NOT NULL';
   match = term.match (/^([\w.-]+)(:|=|>=|<=|>|<)(.+)$/);
   var field = match ? match [1] : undefined, op = match ? match [2] : ':';
   var column = ! field ? 'raw' : (field === 'tag' ? 'value' : "json_extract (fields, " + jsonPath (field) + ")");
   var wrap = function (condition) {
      return field === 'tag' ? 'EXISTS (SELECT 1 FROM json_each (tags) WHERE ' + condition + ')' : condition;
   }
   // Smart case: an all-lowercase term matches any case via LIKE (ASCII case-insensitive, and much faster than lower ()); any uppercase makes it case-sensitive.
   var contains = function (value) {
      return value === value.toLowerCase ()
         ? column + ' LIKE ' + quote ('%' + value.replace (/[\\%_]/g, '\\$&') + '%') + " ESCAPE '\\'"
         : 'instr (' + column + ', ' + quote (value) + ') > 0';
   }
   // Text values compare as text; other values by their JSON (`fields -> path` gives 50 as '50', true as 'true').
   var exact = function (value) {
      if (field === 'tag') return 'value = ' + quote (value);
      return '(' + column + ' = ' + quote (value) + ' OR (fields -> ' + jsonPath (field) + ') = ' + quote (value) + ')';
   }
   if (! field) return contains (term.replace (/"/g, ''));
   if (op !== ':' && op !== '=') {
      var value = match [3], number = /^-?\d+(\.\d+)?$/.test (value);
      var types = number ? "IN ('integer', 'real')" : "= 'text'";
      var typed = field === 'tag' ? 'type ' + types : 'json_type (fields, ' + jsonPath (field) + ') ' + types;
      return wrap ('(' + typed + ' AND ' + column + ' ' + op + ' ' + (number ? value : quote (value.replace (/"/g, ''))) + ')');
   }
   var values = splitValues (match [3]);
   if (! values.length) values = [{value: match [3].replace (/"/g, ''), exact: op === '='}];
   return wrap ('(' + dale.go (values, function (v) {
      return v.exact || op === '=' ? exact (v.value) : contains (v.value);
   }).join (' OR ') + ')');
}

// Splits a query into its search terms and its directives:
// - @not negates the term after it: `a @not b` is a AND NOT b. A log without the field counts as not matching it, so `@not code:500` keeps logs that have no code.
// - @ctx:N shows N logs on each side of each match, as neighbors in time within the same day.
// - @old shows the oldest logs first. It's the same as @sortr.
// - @last:N keeps only logs from the last N days; @lasty:N, @lastM:N, @lastd:N, @lasth:N, @lastm:N, @lasts:N count in years, months, days (same as @last:N), hours, minutes, seconds.
// - @from:N and @to:N keep only logs from N days ago or later, and from N days ago or earlier, with the same units as @last: `@fromd:7 @tod:3` is from 7 to 3 days ago. @last:N is @from:N.
// - @sort:field shows the logs with the largest values of the field first, like time goes newest first; @sortr:field reverses it (smallest first, ties oldest first). Logs without the field go last; ties go by time.
//   Without a field they sort by time: @sort is the default order, so it does nothing, and @sortr is @old. Not with @ctx (contexts follow time) or graphs.
// - @show:field,... shows only those fields of each log (nested ones too, as in @show:cpu.cores), in that order. Time and tags are always shown.
// - Graphs, one point per day:
//   - @count: how many logs match.
//   - @count:field: how many matching logs have each value of the field.
//   - @sum:field, @avg:field, @min:field, @max:field: over the field's numeric values in matching logs.
//   - @pN:field: the Nth percentile (nearest rank) of the field's numeric values in matching logs, as in @p95:ms.
//   - @values:field: how many distinct values the field takes in matching logs.
//   - @values: how many distinct top-level keys the fields of matching logs have (which fields exist, and how many logs have each).
//   A suffix of y, M, d, h, m or s makes it one point per year, month, day (the default), hour, minute or second instead: @countM, @countd, @avgm:ms, @p99h:ms.
//   @group:field splits a graph into one series per value of the field (the 8 with most logs), as in @p95:ms @group:fn. Logs without the field go in `(none)`.
//   @group:a,b,... makes one series per combination of values, labelled `a · b`. A missing field is `(none)` in its place.
//   @count @group:field is the same as @count:field; @count @group:a,b stacks a bar per combination of a and b, and @count:a @group:b per pair of values. Without a graph, or without a field, @group is ignored.
// Only one graph for now: the first graph directive wins.
var UNITS = {y: 'year', M: 'month', d: 'day', h: 'hour', m: 'minute', s: 'second'};

var parse = function (query) {
   var parsed = {terms: [], ctx: 0};
   dale.go (query.match (/(?:[^\s"]+|"[^"]*")+/g) || [], function (term) {
      var match = term.match (/^@ctx:(\d+)$/);
      if (match) return parsed.ctx = Number (match [1]);
      if (term === '@old') return parsed.old = true;
      match = term.match (/^@(last|from|to)([yMdhms]?):(\d+)$/);
      if (match) {
         var key = match [1] === 'last' ? 'from' : match [1];
         if (! parsed [key]) parsed [key] = {unit: UNITS [match [2]] || 'day', n: Number (match [3])};
         return;
      }
      // @sortr reverses the order, whatever it sorts by, which is all @old does.
      match = term.match (/^@sort(r?)(?::([\w.-]*))?$/);
      if (match) {
         if (match [1]) parsed.old = true;
         if (match [2] && ! parsed.sort) parsed.sort = match [2];
         return;
      }
      match = term.match (/^@show:([\w.-]+(?:,[\w.-]+)*)$/);
      if (match) {
         parsed.show = (parsed.show || []).concat (dale.fil (match [1].split (','), undefined, function (field) {
            if (! inc (parsed.show || [], field)) return field;
         }));
         return;
      }
      match = term.match (/^@(count|values)([yMdhms]?)$/) || term.match (/^@(count|sum|avg|min|max|values|p\d{1,3})([yMdhms]?):([\w.-]+)$/);
      if (match && (match [1] [0] !== 'p' || Number (match [1].slice (1)) <= 100)) {
         if (! parsed.metric) parsed.metric = {kind: match [1] [0] === 'p' ? 'p' : match [1], unit: UNITS [match [2]] || 'day', field: match [3]};
         if (parsed.metric.kind === 'p' && ! parsed.metric.pct) parsed.metric.pct = Number (match [1].slice (1));
         return;
      }
      if (/^@group:?$/.test (term)) return;
      match = term.match (/^@group:([\w.-]+(?:,[\w.-]+)*)$/);
      if (match) {
         // A field given twice counts once.
         var fields = match [1].split (',');
         if (! parsed.group) parsed.group = dale.fil (fields, undefined, function (field, k) {
            if (fields.indexOf (field) === k) return field;
         });
         return;
      }
      parsed.terms.push (term);
   });
   if (parsed.metric && parsed.group) {
      // @count already splits by the values of its field. Several fields stay a group, so their labels keep the order they were written in.
      if (parsed.metric.kind === 'count' && ! parsed.metric.field && parsed.group.length === 1) parsed.metric.field = parsed.group [0];
      else parsed.metric.group = parsed.group;
   }
   return parsed;
}

// The start of the @last and @from window (or the end of the @to window), as an ISO date, counting back from `now` (a timestamp, fixed per query so that pages agree).
var since = function (last, now) {
   var date = new Date (now);
   if (last.unit === 'year')   date.setUTCFullYear (date.getUTCFullYear () - last.n);
   if (last.unit === 'month')  date.setUTCMonth (date.getUTCMonth () - last.n);
   if (last.unit === 'day')    date.setUTCDate (date.getUTCDate () - last.n);
   if (last.unit === 'hour')   date.setTime (date.getTime () - last.n * 60 * 60 * 1000);
   if (last.unit === 'minute') date.setTime (date.getTime () - last.n * 60 * 1000);
   if (last.unit === 'second') date.setTime (date.getTime () - last.n * 1000);
   return date.toISOString ();
}

var toSQL = function (query, now) {
   var parsed = parse (query), terms = parsed.terms, ctx = parsed.ctx, metric = parsed.metric;
   // Terms are ANDed, except that @or joins the two terms around it with OR: `a b @or c d` is a AND (b OR c) AND d, and `a @or b @or c` is (a OR b OR c).
   // @not negates the next term (also inside an @or: `a @or @not b`). A @or with no term on one side, or a @not with no term after it, is ignored.
   var groups = [], or = false, not = false;
   dale.go (terms, function (term) {
      if (term === '@or') return or = groups.length > 0;
      if (term === '@not') return not = ! not;
      // A condition is NULL when the log lacks the field; COALESCE makes that a non-match, so NOT keeps those logs.
      var condition = not ? 'NOT COALESCE (' + toCondition (term) + ', 0)' : toCondition (term);
      if (or) groups [groups.length - 1].push (condition);
      else groups.push ([condition]);
      or = not = false;
   });
   var conditions = dale.go (groups, function (ors) {
      return ors.length > 1 ? '(' + ors.join (' OR ') + ')' : ors [0];
   });
   if (parsed.from) conditions.push ('t >= ' + quote (since (parsed.from, now)));
   if (parsed.to)   conditions.push ('t <= ' + quote (since (parsed.to, now)));
   // Graphs return one row per bucket (per bucket and value for @count:field and @values:field), with n = how many logs went into it.
   // Buckets are prefixes of t (an ISO date): `2026`, `2026-11`, `2026-11-27`, `2026-11-27T10`, `2026-11-27T10:05`, `2026-11-27T10:05:03`.
   // Each day file is queried separately, so a year or month bucket comes back as one row per day: drawGraph merges them.
   // That's why @values returns its distinct values rather than COUNT (DISTINCT): distinct counts from different days can't be added up.
   if (metric) {
      var bucket = metric.unit === 'day' ? 'day' : 'substr (t, 1, ' + {year: 4, month: 7, hour: 13, minute: 16, second: 19} [metric.unit] + ')';
      var path = metric.field && jsonPath (metric.field), value = 'json_extract (fields, ' + path + ')', select;
      var where = function () {return conditions.length ? ' WHERE ' + conditions.join (' AND ') : ''};
      // With @group, every query also returns grp (NULL for logs without the field) and groups by it, so rows are per bucket and group.
      // With several group fields, grp is a JSON array of their values: one column still, so every query below groups by it unchanged, and each combination is its own group.
      var grpValue = metric.group && (metric.group.length === 1 ? 'json_extract (fields, ' + jsonPath (metric.group [0]) + ')' : 'json_array (' + dale.go (metric.group, function (field) {
         return 'json_extract (fields, ' + jsonPath (field) + ')';
      }).join (', ') + ')');
      var grp = metric.group ? ', ' + grpValue + ' AS grp' : '', byGrp = metric.group ? ', grp' : '';
      // @values without a field: each top-level key of fields, with how many logs have it, like @values:field does with values.
      // Logs are filtered (and bucketed) in a subquery first, so that json_each's own columns (key, value, id, type...) can't clash with the conditions.
      // It groups by k.key, not by the alias: a bare `value` in GROUP BY would be json_each's value column.
      if (metric.kind === 'values' && ! metric.field) {
         conditions.push ("json_type (fields) = 'object'");
         return 'SELECT bucket' + byGrp + ', k.key AS value, COUNT (*) AS n FROM (SELECT ' + bucket + ' AS bucket' + grp + ', fields FROM logs' + where () + ') AS l, json_each (l.fields) AS k GROUP BY bucket' + byGrp + ', k.key';
      }
      if (! metric.field) select = 'COUNT (*) AS n';
      else if (metric.kind === 'count' || metric.kind === 'values') {
         conditions.push ('json_type (fields, ' + path + ') IS NOT NULL');
         select = value + ' AS value, COUNT (*) AS n';
      }
      else {
         // Only numbers count (SUM and AVG would read other text as 0, MIN and MAX would compare it as text).
         conditions.push ("json_type (fields, " + path + ") IN ('integer', 'real')");
         if (metric.kind === 'p') {
            // Percentiles of different days can't be combined, so year and month buckets get each value with its count, and drawGraph finds the percentile.
            if (metric.unit === 'year' || metric.unit === 'month') return 'SELECT ' + bucket + ' AS bucket' + grp + ', ' + value + ' AS value, COUNT (*) AS n FROM logs' + where () + ' GROUP BY bucket' + byGrp + ', value';
            // Smaller buckets fit in one day file: the nearest-rank percentile is the value at position ceil (n * pct / 100) in sorted order.
            return 'SELECT bucket' + byGrp + ', v AS value, n FROM (SELECT bucket' + byGrp + ', v, ROW_NUMBER () OVER (PARTITION BY bucket' + byGrp + ' ORDER BY v) AS rank, COUNT (*) OVER (PARTITION BY bucket' + byGrp + ') AS n FROM (SELECT ' + bucket + ' AS bucket' + grp + ', ' + value + ' AS v FROM logs' + where () + ')) WHERE rank = MAX (1, (n * ' + metric.pct + ' + 99) / 100)';
         }
         select = metric.kind.toUpperCase () + ' (' + value + ') AS value, COUNT (*) AS n';
      }
      return 'SELECT ' + bucket + ' AS bucket' + grp + ', ' + select + ' FROM logs' + where () + ' GROUP BY bucket' + byGrp + ((metric.kind === 'count' || metric.kind === 'values') && metric.field ? ', value' : '');
   }
   // @old flips the order within each day; the server flips the order of the days (see `old` in the logs query).
   var dir = parsed.old ? 'ASC' : 'DESC';
   // @sort selects the field as `sort`, for the server to merge the days by, and orders by it (logs without it last), then by time.
   if (parsed.sort && ! ctx) return 'SELECT *, json_extract (fields, ' + jsonPath (parsed.sort) + ') AS sort FROM logs' + (conditions.length ? ' WHERE ' + conditions.join (' AND ') : '') + ' ORDER BY sort IS NULL, sort ' + dir + ', t ' + dir + ', id ' + dir;
   if (! ctx || ! conditions.length) return 'SELECT * FROM logs' + (conditions.length ? ' WHERE ' + conditions.join (' AND ') : '') + ' ORDER BY t ' + dir + ', id ' + dir;
   // Each condition is 0 or 1 (NULL for a missing field), so MAX over the window is 1 when any log within ctx rows matches. Overlapping contexts merge, without duplicates.
   // pos is each log's position in the day, newest first whatever the display order, so the client can tell which results are contiguous and how far each one is from a match.
   var hit = '(' + conditions.join (' AND ') + ')';
   return 'SELECT * FROM (SELECT *, ' + hit + ' AS hit, MAX ' + hit + ' OVER (ORDER BY t DESC, id DESC ROWS BETWEEN ' + ctx + ' PRECEDING AND ' + ctx + ' FOLLOWING) AS near, ROW_NUMBER () OVER (ORDER BY t DESC, id DESC) AS pos FROM logs) WHERE near ORDER BY t ' + dir + ', id ' + dir;
}

// The XHR of the logs query in flight, if any.
var inflight;

// A fresh object per logs query: responses from any earlier query (or earlier page) are ignored.
var current;

// Logs come in pages of this many.
var PAGE = 100;

// @page:N (anywhere in the query, also after raw SQL) shows the Nth page of logs. The arrows rewrite it in the query, so a query is always copy-pastable with its page.
var PAGE_TERM = /(^|\s)@page:(\d+)(?=\s|$)/;

var pageOf = function (query) {
   var match = query.match (PAGE_TERM);
   return {n: match ? Math.max (1, Number (match [2])) : 1, rest: query.replace (PAGE_TERM, '$1').trim ()};
}

// Page 1 is the default, so it's written as no @page at all.
var withPage = function (query, n) {
   var rest = query.match (PAGE_TERM) ? query.replace (PAGE_TERM, '$1').replace (/\s+$/, '') : query.replace (/\s+$/, '');
   if (n === 1) return rest;
   return query.match (PAGE_TERM) ? query.replace (PAGE_TERM, '$1@page:' + n) : rest + ' @page:' + n;
}

// The query (without @page) last run, and when: changing only the page keeps that moment, so @last covers the same window on every page.
var lastRun = {};

// The timeout that fires the logs query once typing pauses.
var debounce;

// The interval that re-runs the query every second while tail is on.
var tailing;

// The count request in flight, and the SQL the shown total is for (with when it was asked for): another page of the same query keeps the total, and tail refreshes it at most every 10 seconds.
var counting, counted = {};

// Bytes as B, KB or MB.
var size = function (bytes) {
   if (bytes < 1024) return bytes + ' B';
   if (bytes < 1024 * 1024) return Math.round (bytes / 1024) + ' KB';
   return (bytes / 1024 / 1024).toFixed (1) + ' MB';
}

// Changes to the query less than a second apart (typing) share one history entry, so back goes to the query before them, not to the previous character.
// `editing` is the timeout that ends the current entry; while it's pending, query changes replace that entry instead of adding one.
var editing;

// The query in the URL's hash. A hash typed by hand may not be valid percent-encoding (a bare `%`): then it's taken as is.
var hashQuery = function () {
   var hash = window.location.hash.slice (1);
   try {return decodeURIComponent (hash)}
   catch (error) {return hash}
}

// *** GRAPH ***

// The Chart.js instance currently drawn, if any.
var graph;

var palette = ['#94b8ff', '#ff7a75', '#7ee2a8', '#ffd27a', '#c39bff', '#6fd8e6', '#ff9fd0', '#c8d17a'];

// What a graph shows, shared by the graph and the table below it: a label per bucket with hits (oldest first), and the series drawn over them.
// @count gives stacked bars, one series per value; everything else gives a line (one per group with @group), each with how many logs went into each point (n).
var graphData = function (metric) {
   // Only buckets with at least one hit, oldest first.
   var days = dale.keys (dale.obj (metric.rows, function (row) {
      if (row.n > 0) return [row.bucket, true];
   })).sort ();
   // `2026-11-27T10` reads as `2026-11-27 10:00`, `2026-11-27T10:05` as `2026-11-27 10:05`.
   var label = function (day) {
      return day.replace ('T', ' ') + (metric.unit === 'hour' ? ':00' : '');
   }
   var labels = dale.go (days, label);
   // Several group fields come as a JSON array of values: `a · b`, with `(none)` for a missing one.
   var groupLabel = function (row) {
      var one = function (value) {return value === null || value === undefined ? '(none)' : String (value)};
      if (metric.group.length > 1) return dale.go (teishi.parse (row.grp), one).join (' · ');
      return one (row.grp);
   }

   if (metric.kind === 'count') {
      // One stacked series per value (per group and value with @group): the 8 most frequent, the rest summed as 'other'.
      var counts = {}, totals = {};
      dale.go (metric.rows, function (row) {
         // `group · value`; just the group for @count @group:a,b, and `logs` for a bare @count.
         var value = dale.fil ([metric.group ? groupLabel (row) : undefined, metric.field ? String (row.value) : (metric.group ? undefined : 'logs')], undefined, function (part) {return part}).join (' · ');
         counts [row.bucket] = counts [row.bucket] || {};
         counts [row.bucket] [value] = (counts [row.bucket] [value] || 0) + row.n;
         totals [value] = (totals [value] || 0) + row.n;
      });
      var values = dale.keys (totals).sort (function (a, b) {return totals [b] - totals [a]});
      var top = values.slice (0, palette.length), rest = values.slice (palette.length);
      var datasets = dale.go (top, function (value, k) {
         return {label: value, backgroundColor: palette [k], data: dale.go (days, function (day) {
            return (counts [day] || {}) [value] || 0;
         })};
      });
      if (rest.length) datasets.push ({label: 'other (' + rest.length + ')', backgroundColor: css.colors.dgray, data: dale.go (days, function (day) {
         return dale.acc (rest, 0, function (sum, value) {return sum + ((counts [day] || {}) [value] || 0)});
      })});
      return {type: 'bar', labels: labels, datasets: datasets};
   }

   // sum, avg, min, max, pN and values: one value per bucket, as a line; with @group, one line per group.
   // Rows for the same bucket and group (from different days, or different values for @values) are merged: avg is weighted by n, which makes it exact.
   // Groups are keyed with their type, so that 1 and '1' stay apart.
   var series = {}, all = {}, name = (metric.kind === 'p' ? 'p' + metric.pct : metric.kind) + ' ' + (metric.field || 'keys');
   dale.go (metric.rows, function (row) {
      var group = metric.group ? typeof row.grp + ':' + row.grp : '';
      var s = series [group] = series [group] || {label: metric.group ? groupLabel (row) : name, byDay: {}, n: 0};
      s.n += row.n;
      var byDay = s.byDay, merged = byDay [row.bucket];
      // Percentile rows are values with their counts (or, for buckets inside a day, the percentile itself with the bucket's count): collected here, resolved below.
      if (metric.kind === 'p') {
         merged = byDay [row.bucket] = merged || {pairs: [], n: 0};
         merged.pairs.push ([row.value, row.n]);
         return merged.n += row.n;
      }
      // Each distinct value is kept with how many logs have it, per bucket and across all buckets. The type goes in the key so that 1 and '1' stay apart.
      if (metric.kind === 'values') {
         merged = byDay [row.bucket] = merged || {values: {}, n: 0};
         var key = typeof row.value + ':' + row.value;
         merged.values [key] = merged.values [key] || {value: row.value, n: 0};
         merged.values [key].n += row.n;
         merged.value = dale.keys (merged.values).length;
         all [key] = all [key] || {value: row.value, n: 0};
         all [key].n += row.n;
         return merged.n += row.n;
      }
      if (! merged) return byDay [row.bucket] = {value: row.value, n: row.n};
      if (metric.kind === 'sum') merged.value += row.value;
      if (metric.kind === 'min') merged.value = Math.min (merged.value, row.value);
      if (metric.kind === 'max') merged.value = Math.max (merged.value, row.value);
      if (metric.kind === 'avg') merged.value = (merged.value * merged.n + row.value * row.n) / (merged.n + row.n);
      merged.n += row.n;
   });
   // Nearest rank: the smallest value with at least ceil (n * pct / 100) logs at or below it.
   if (metric.kind === 'p') dale.go (series, function (s) {
      dale.go (s.byDay, function (merged) {
         var rank = Math.max (1, Math.ceil (merged.n * metric.pct / 100)), seen = 0;
         merged.pairs.sort (function (a, b) {return a [0] - b [0]});
         dale.stop (merged.pairs, true, function (pair) {
            seen += pair [1];
            if (seen >= rank) return merged.value = pair [0], true;
         });
      });
   });
   // Distinct values as [value, n] pairs, most frequent first.
   var sortValues = function (values) {
      return dale.go (values, function (v) {return [v.value, v.n]}).sort (function (a, b) {return b [1] - a [1]});
   }
   // The 8 groups with most logs get a line. There's no 'other' line: percentiles of different groups can't be combined.
   var ranked = dale.go (series, function (s) {return s}).sort (function (a, b) {return b.n - a.n});
   var shown = ranked.slice (0, palette.length);
   // Only buckets where a line shown has logs.
   days = dale.keys (dale.acc (shown, {}, function (acc, s) {
      dale.go (s.byDay, function (merged, day) {if (merged.n > 0) acc [day] = true});
      return acc;
   })).sort ();
   var data = {type: 'line', labels: dale.go (days, label), hidden: ranked.length - shown.length, datasets: dale.go (shown, function (s, k) {
      return {
         label: s.label,
         borderColor: palette [k],
         backgroundColor: palette [k],
         // A group without logs in a bucket leaves a gap there.
         data: dale.go (days, function (day) {
            return s.byDay [day] ? s.byDay [day].value : null;
         }),
         n: dale.go (days, function (day) {
            return s.byDay [day] ? s.byDay [day].n : 0;
         }),
      };
   })};
   // How many logs went into each bucket, across the lines shown.
   data.n = dale.go (days, function (day, k) {
      return dale.acc (data.datasets, 0, function (sum, dataset) {return sum + dataset.n [k]});
   });
   // @values (without @group) also gives the distinct values in each bucket, and across all of them.
   if (metric.kind === 'values' && ! metric.group) {
      data.values = dale.go (days, function (day) {
         return sortValues (shown [0].byDay [day].values);
      });
      data.all = sortValues (all);
   }
   return data;
}

// Line values are rounded to two decimals, in the tooltip and in the table.
var round = function (value) {
   return Math.round (value * 100) / 100;
}

// While hovering a line graph, a hairline marks the bucket the tooltip is about. Drawn under the lines.
var crosshair = {id: 'crosshair', beforeDatasetsDraw: function (graph) {
   var active = graph.tooltip && graph.tooltip.getActiveElements ();
   if (graph.config.type !== 'line' || ! active || ! active.length) return;
   var x = active [0].element.x, area = graph.chartArea, context = graph.ctx;
   context.save ();
   context.strokeStyle = css.colors.dgray;
   context.globalAlpha = 0.5;
   context.lineWidth = 1;
   context.beginPath ();
   context.moveTo (x, area.top);
   context.lineTo (x, area.bottom);
   context.stroke ();
   context.restore ();
}};

var drawGraph = function () {
   if (graph) graph.destroy ();
   graph = undefined;
   var metric = B.get ('metric'), canvas = document.getElementById ('graph');
   if (! metric || ! canvas || ! window.Chart) return;

   Chart.defaults.color = css.colors.dgray;
   Chart.defaults.borderColor = css.colors.dborder;
   Chart.defaults.font.family = getComputedStyle (document.body).fontFamily;
   Chart.defaults.font.size = 12;

   var data = graphData (metric), surface = css.colors.dmidnight, single = data.datasets.length === 1;

   if (data.type === 'bar') dale.go (data.datasets, function (dataset) {
      // Thin columns, separated by a 2px gap in the page's color, with only the top of each stack rounded.
      dataset.maxBarThickness = 24;
      dataset.borderWidth = {top: 2};
      dataset.borderColor = surface;
      dataset.borderRadius = function (context) {
         var datasets = context.chart.data.datasets;
         // Topmost when no visible series above it has a value in this bucket.
         var top = dale.stop (dale.times (datasets.length - 1 - context.datasetIndex, context.datasetIndex + 1), false, function (k) {
            if (context.chart.isDatasetVisible (k) && datasets [k].data [context.dataIndex]) return false;
         }) !== false;
         return top ? {topLeft: 4, topRight: 4} : 0;
      }
   });
   else dale.go (data.datasets, function (dataset) {
      // 2px smooth lines without dots, except where a point has no neighbors (it would be invisible otherwise). Monotone curves never overshoot the data.
      dataset.borderWidth = 2;
      dataset.cubicInterpolationMode = 'monotone';
      dataset.pointBackgroundColor = dataset.borderColor;
      dataset.pointRadius = function (context) {
         var values = context.dataset.data, k = context.dataIndex;
         return values [k] !== null && values [k - 1] == null && values [k + 1] == null ? 3 : 0;
      }
      dataset.pointHoverRadius = 5;
      dataset.pointHoverBorderWidth = 2;
      dataset.pointHoverBorderColor = surface;
      // A lone line gets a faint wash under it; several lines would muddy each other.
      if (single) {
         dataset.fill = 'origin';
         dataset.backgroundColor = dataset.borderColor + '1a';
      }
   });

   var config = {type: data.type, data: {labels: data.labels, datasets: data.datasets}, plugins: [crosshair], options: {
      animation: false,
      maintainAspectRatio: false,
      // Hovering anywhere over a bucket shows all its series.
      interaction: {mode: 'index', intersect: false},
      layout: {padding: {top: 4}},
      scales: {
         x: {stacked: data.type === 'bar', grid: {display: false}, ticks: {maxRotation: 0, autoSkipPadding: 16}},
         y: {stacked: data.type === 'bar', beginAtZero: true, border: {display: false}, grid: {drawTicks: false}, ticks: {maxTicksLimit: 6, padding: 8}},
      },
      plugins: {
         // One series needs no legend: the query says what it is.
         legend: {display: ! single, align: 'start', labels: {usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 16}},
         tooltip: {
            backgroundColor: css.colors.dinput,
            borderColor: css.colors.dborder,
            borderWidth: 1,
            titleColor: css.colors.dtext,
            bodyColor: css.colors.dtext,
            padding: 10,
            cornerRadius: 4,
            boxPadding: 4,
            usePointStyle: true,
            // Series without logs in the bucket are left out: a gap in a line, a zero in a stack (a line's own 0 is a value, so it stays).
            filter: function (item) {return item.raw !== null && (data.type === 'line' || item.raw !== 0)},
            callbacks: {labelPointStyle: function () {return {pointStyle: 'circle'}}},
         },
      },
   }};
   if (data.type === 'line') config.options.plugins.tooltip.callbacks.label = function (item) {
      var n = item.dataset.n [item.dataIndex];
      return item.dataset.label + ': ' + round (item.raw) + ' (' + n + (n === 1 ? ' log)' : ' logs)');
   }
   if (data.hidden) config.options.plugins.title = {display: true, align: 'start', text: '+' + data.hidden + ' more group' + (data.hidden === 1 ? '' : 's') + ' not shown'};
   graph = new Chart (canvas, config);
}

// *** NATIVE RESPONDERS ***

// Back and forward load the query in the URL. Stepping through entries made with pushState fires popstate (not always hashchange); editing the hash by hand fires hashchange.
// When both fire, the second sets the same query, which isn't a change. Either way the entry being typed into is left, so typing after it starts a new one.
dale.go (['popstate', 'hashchange'], function (event) {
   window.addEventListener (event, function () {
      clearTimeout (editing);
      editing = undefined;
      B.call ('read', 'hash');
   });
});

// Escape closes the manual.
document.addEventListener ('keydown', function (ev) {
   if (ev.key === 'Escape' && B.get (['manual', 'open'])) B.call ('set', ['manual', 'open'], false);
});

// *** RESPONDERS ***

B.mrespond ([

   ['get', '*', function (x, cb) {
      c.ajax ('get', x.path [0], {}, '', function (error, rs) {
         cb (x, error, rs);
      });
   }],

   ['read', 'hash', function (x) {
      B.call (x, 'set', 'query', hashQuery ());
   }],

   ['change', 'query', function (x) {
      var query = B.get ('query') || '';
      clearTimeout (debounce);
      // A query that's already in the URL (from back, forward or a link) runs right away.
      if (query === hashQuery ()) return B.call (x, 'query', 'logs');
      // The URL always shows the query: a new history entry after a second without changes, the same entry before that.
      var url = query ? '#' + encodeURIComponent (query) : window.location.pathname + window.location.search;
      if (editing) history.replaceState (null, '', url);
      else         history.pushState (null, '', url);
      clearTimeout (editing);
      editing = setTimeout (function () {editing = undefined}, 1000);
      // Debounce: only query once the user has stopped typing for 150ms.
      debounce = setTimeout (function () {
         B.call (x, 'query', 'logs');
      }, 150);
   }],

   // `quiet` (from tail) skips "Querying…" so the results don't flash every second, and skips the run if the last one hasn't come back yet.
   ['query', 'logs', function (x, quiet) {
      if (quiet && inflight) return;
      // Cancel the previous query's request; the server stops scanning when the connection closes.
      if (inflight) inflight.abort ();
      var token = current = {};
      var page = pageOf (B.get ('query') || ''), query = page.rest;
      var now = query === lastRun.query && page.n !== lastRun.page ? lastRun.now : Date.now ();
      lastRun = {query: query, page: page.n, now: now};
      var isSQL = /^\s*(select|with)\b/i.test (query);
      var sql = isSQL ? query : toSQL (query, now);
      // For the sql checkbox: the SQL this query compiles to (the query itself when it's raw SQL).
      B.call (x, 'set', 'sql', sql);
      var parsed = isSQL ? {} : parse (query), metric = parsed.metric, old = parsed.old;
      // The same cases where toSQL sorts by the field.
      var sort = parsed.sort && ! metric && ! parsed.ctx ? (old ? 'asc' : 'desc') : undefined;
      // Graphs always load everything, so they ignore @page.
      B.call (x, 'set', 'page', metric ? 1 : page.n);
      var skip = metric ? 0 : (page.n - 1) * PAGE;
      // With @last, @from and @to, the server can skip whole day files outside the window.
      var from = parsed.from ? since (parsed.from, now).slice (0, 10) : undefined;
      var to = parsed.to ? since (parsed.to, now).slice (0, 10) : undefined;
      // bytes adds up every response of this query (graphs can take several).
      var start = Date.now (), rows = [], pages = 0, bytes = 0;
      if (! quiet) B.call (x, 'set', 'status', {pending: true});
      var fetch = function (next) {
         // raw only comes back when it's shown (graphs never use it).
         var raw = ! metric && B.get (['show', 'raw']);
         var url = '/log?limit=' + (metric ? 1000 : PAGE) + '&query=' + encodeURIComponent (sql) + (old ? '&old=true' : '') + (raw ? '&raw=1' : '') + (sort ? '&sort=' + sort : '') + (from ? '&from=' + from : '') + (to ? '&to=' + to : '') + (skip ? '&skip=' + skip : '') + (next ? '&day=' + next.day + '&offset=' + next.offset : '');
         var request = c.ajax ('get', url, {}, '', function (error, rs) {
            if (inflight === request.xhr) inflight = undefined;
            if (token !== current) return;
            var ms = Date.now () - start;
            if (error && error.status === 0) return B.call (x, 'set', 'status', {ms: ms, error: 'network error'});
            if (error) {
               B.call (x, 'set', 'status', {ms: ms, error: 'error'});
               return B.call (x, 'set', 'error', (teishi.parse (error.responseText) || {}).error || error.responseText);
            }
            // The size of the response body as received (UTF-8), before parsing.
            bytes += new Blob ([rs.xhr.responseText]).size;
            rows = rows.concat (rs.body.rows);
            // A graph needs every day, so metrics keep paging (up to 10 pages of 1000 rows) instead of stopping at the first page.
            if (metric && rs.body.next && ++pages < 10) return fetch (rs.body.next);
            B.call (x, 'rem', [], 'error');
            if (metric) {
               var buckets = dale.keys (dale.obj (rows, function (row) {if (row.n > 0) return [row.bucket, true]})).length;
               B.call (x, 'set', 'status', {ms: ms, count: buckets, more: !! rs.body.next, unit: metric.unit, bytes: bytes});
               B.call (x, 'set', 'logs', []);
               B.call (x, 'rem', [], 'next');
               return B.call (x, 'set', 'metric', {kind: metric.kind, unit: metric.unit, field: metric.field, pct: metric.pct, group: metric.group, rows: rows});
            }
            // Before the status, so a total for another query is never shown with these results. Without a next page, the total is already known.
            B.call (x, 'count', 'logs', {sql: sql, from: from, to: to, quiet: quiet, known: rs.body.next ? undefined : skip + rows.length});
            B.call (x, 'set', 'status', {ms: ms, count: rows.length, more: !! rs.body.next, bytes: bytes});
            B.call (x, 'rem', [], 'metric');
            B.call (x, 'set', 'only', parsed.show);
            B.call (x, 'set', 'logs', rows);
            B.call (x, 'set', 'next', rs.body.next);
         });
         if (request) inflight = request.xhr;
      }
      fetch ();
   }],

   // The total runs as its own request, so the first page doesn't wait for a scan of the whole window.
   ['count', 'logs', function (x, o) {
      if (o.known !== undefined) {
         if (counting) counting.abort ();
         counting = undefined;
         counted = {sql: o.sql, at: Date.now ()};
         return B.call (x, 'set', 'total', o.known);
      }
      // Tail keeps a count still running, and a total under 10 seconds old. Otherwise, another page of the same query keeps its total.
      if (o.quiet ? (counting || Date.now () - counted.at < 10000) : o.sql === counted.sql) return;
      if (counting) counting.abort ();
      // Tail keeps showing the last total until the new one arrives.
      if (! o.quiet) B.call (x, 'rem', [], 'total');
      var mine = counted = {sql: o.sql, at: Date.now ()};
      var request = c.ajax ('get', '/log/count?query=' + encodeURIComponent (o.sql) + (o.from ? '&from=' + o.from : '') + (o.to ? '&to=' + o.to : ''), {}, '', function (error, rs) {
         if (counted !== mine) return;
         counting = undefined;
         if (error) return B.call (x, 'rem', [], 'total');
         B.call (x, 'set', 'total', rs.body.total);
      });
      counting = request && request.xhr;
   }],

   // Posts the file as text/plain, so the server stores it line by line as it arrives (and deduplicates its lines), whatever the file's own type.
   ['upload', 'file', function (x, file) {
      if (! file) return;
      // Clearing the input means picking the same file again still fires onchange.
      document.getElementById ('file').value = '';
      B.call (x, 'set', 'upload', {pending: true, name: file.name});
      fetch ('/log', {method: 'POST', headers: {'content-type': 'text/plain; charset=utf-8'}, body: file}).then (function (response) {
         return response.text ().then (function (text) {
            var body = teishi.parse (text) || {};
            if (! response.ok) return B.call (x, 'set', 'upload', {name: file.name, error: body.error || text, count: body.count, duplicates: body.duplicates});
            B.call (x, 'set', 'upload', {name: file.name, count: body.count, duplicates: body.duplicates});
            // New logs change the total even though the SQL is the same.
            counted = {};
            B.call (x, 'query', 'logs');
         });
      }).catch (function () {
         B.call (x, 'set', 'upload', {name: file.name, error: 'network error'});
      });
   }],

   // The arrows only rewrite @page in the query; the query change runs it.
   ['page', 'next', function (x) {
      if (! B.get ('next')) return;
      B.call (x, 'set', 'query', withPage (B.get ('query') || '', (B.get ('page') || 1) + 1));
   }],

   ['page', 'prev', function (x) {
      var page = B.get ('page') || 1;
      if (page < 2) return;
      B.call (x, 'set', 'query', withPage (B.get ('query') || '', page - 1));
   }],

   // The rows only carry raw when it was asked for, so showing it runs the query again.
   ['change', ['show', 'raw'], function (x) {
      B.call (x, 'query', 'logs');
   }],

   // Tail re-runs the query every second. Each run gets a fresh `now`, so @last moves forward too.
   ['change', 'tail', function (x) {
      clearInterval (tailing);
      tailing = undefined;
      if (! B.get ('tail')) return;
      tailing = setInterval (function () {
         if (! document.hidden) B.call (x, 'query', 'logs', true);
      }, 1000);
   }],

   // Chart.js draws on the canvas imperatively, so the graph is redrawn after the view has rendered the canvas.
   ['change', 'metric', function (x) {
      // A new graph starts with its lists of values folded.
      B.call (x, 'rem', ['show'], 'values');
      setTimeout (drawGraph);
   }],

   // Opening the manual focuses its search and stops the page behind it from scrolling; closing it gives the focus back to the query.
   ['change', ['manual', 'open'], function (x) {
      var open = B.get (['manual', 'open']);
      document.body.style.overflow = open ? 'hidden' : '';
      setTimeout (function () {
         var input = open ? document.getElementById ('manual-search') : document.querySelector ('.query');
         if (input) input.focus ();
      });
   }],

   // Clicking an example in the manual runs it.
   ['manual', 'try', function (x, query) {
      B.call (x, 'set', ['manual', 'open'], false);
      B.call (x, 'set', 'query', query);
   }],
]);

// *** VIEWS ***

var css = {
   colors: {
      dborder:   '#2a3550',
      dfield:    '#94b8ff',
      dgray:     '#9aa4bf',
      dinput:    '#0d1424',
      dmidnight: '#141b2d',
      dred:      '#ff7a75',
      dstripe:   '#1a2338',
      dtext:     '#e6e9f2',
   },
   // The manual: destek's own dark blues, a step lighter than the page so the panel stands out from it.
   manual: {
      panel:     '#182139',
      paper:     '#1f2a44',
      line:      '#2a3550',
      ink:       '#e6e9f2',
      body:      '#c3cade',
      muted:     '#9aa4bf',
      accent:    '#94b8ff',
      field:     '#0d1424',
      glow:      'rgba(148, 184, 255, .28)',
   },
   fonts: {
      serif: "ui-serif, 'Tiempos Text', 'Iowan Old Style', Georgia, 'Times New Roman', serif",
      sans:  "ui-sans-serif, -apple-system, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif",
      mono:  "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
   },
}

css.style = [

   // *** BODY ***

   ['body', {
      'background-color': css.colors.dmidnight,
      color: css.colors.dtext,
      margin: 0,
   }],

   // *** COLORS ***

   dale.go (css.colors, function (color, name) {
      return [
         ['.bg-' + name, {'background-color': color}],
         ['.' + name, {color: color}],
         ['.b--' + name, {'border-color': color}],
      ];
   }),

   // *** QUERY ***

   ['.outline-0:focus', {outline: 'none'}],
   ['.query:focus', {'border-color': css.colors.dfield}],
   ['.query::placeholder', {color: css.colors.dgray}],

   // *** TABLE ***

   ['.logs .stripe', {'background-color': css.colors.dstripe}],
   ['.logs .row:hover', {'background-color': css.colors.dborder}],
   ['.text', {
      'max-width': '30ch',
      'overflow-wrap': 'anywhere',
      width: 'max-content',
   }],

   // *** MANUAL ***

   ['.manual-backdrop', {
      position: 'fixed',
      top: 0, right: 0, bottom: 0, left: 0,
      'z-index': '10',
      display: 'flex',
      'align-items': 'center',
      'justify-content': 'center',
      padding: '4vh 16px',
      'background-color': 'rgba(20, 20, 19, 0.55)',
      'backdrop-filter': 'blur(6px)',
      '-webkit-backdrop-filter': 'blur(6px)',
      animation: 'manual-fade .18s ease-out',
   }],
   ['.manual', {
      display: 'flex',
      'flex-direction': 'column',
      width: '100%',
      'max-width': '780px',
      'max-height': '88vh',
      overflow: 'hidden',
      'background-color': css.manual.panel,
      color: css.manual.ink,
      'border-radius': '18px',
      'box-shadow': '0 30px 80px rgba(0, 0, 0, .45), 0 0 0 1px rgba(255, 255, 255, .06)',
      'font-family': css.fonts.sans,
      animation: 'manual-rise .26s cubic-bezier(.2, .8, .2, 1)',
   }],
   ['.manual-head', {
      padding: '26px 32px 18px',
      'border-bottom': '1px solid ' + css.manual.line,
      background: 'linear-gradient(180deg, ' + css.manual.paper + ' 0%, ' + css.manual.panel + ' 100%)',
   }],
   ['.manual-title', {
      'font-family': css.fonts.serif,
      'font-size': '28px',
      'letter-spacing': '-0.01em',
   }],
   ['.manual-close', {
      cursor: 'pointer',
      color: css.manual.muted,
      'font-size': '26px',
      'line-height': '1',
      padding: '2px 8px 4px',
      'border-radius': '8px',
      transition: 'all .15s',
   }],
   ['.manual-close:hover', {color: css.manual.ink, 'background-color': css.manual.paper}],
   ['.manual-lede', {
      'font-family': css.fonts.serif,
      'font-size': '16px',
      'line-height': '1.5',
      color: css.manual.body,
      margin: '10px 0 16px',
   }],
   ['.manual-search', {
      width: '100%',
      'box-sizing': 'border-box',
      padding: '12px 16px',
      'font-family': css.fonts.sans,
      'font-size': '16px',
      color: css.manual.ink,
      'background-color': css.manual.field,
      border: '1px solid ' + css.manual.line,
      'border-radius': '12px',
      outline: 'none',
      transition: 'border-color .15s, box-shadow .15s',
   }],
   ['.manual-search:focus', {'border-color': css.manual.accent, 'box-shadow': '0 0 0 4px rgba(148, 184, 255, .18)'}],
   ['.manual-search::placeholder', {color: css.manual.muted}],
   ['.manual-results', {display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0'}],
   ['.manual-body', {overflow: 'auto', padding: '4px 32px 28px'}],
   ['.manual-section', {
      'font-family': css.fonts.serif,
      'font-size': '19px',
      margin: '24px 0 4px',
      'padding-bottom': '6px',
      'border-bottom': '1px solid ' + css.manual.line,
   }],
   ['.manual-number', {color: css.manual.accent, 'margin-right': '10px', 'font-size': '15px'}],
   ['.manual-item', {
      display: 'grid',
      'grid-template-columns': 'minmax(140px, 210px) 1fr',
      gap: '6px 20px',
      padding: '11px 0',
      'border-bottom': '1px dashed ' + css.manual.line,
   }],
   ['.manual-term', {
      'font-family': css.fonts.mono,
      'font-size': '13.5px',
      color: css.manual.accent,
      'overflow-wrap': 'anywhere',
      'padding-top': '2px',
   }],
   ['.manual-text', {'font-size': '14.5px', 'line-height': '1.55', color: css.manual.body}],
   ['.manual-code', {
      'font-family': css.fonts.mono,
      'font-size': '12.5px',
      color: css.manual.ink,
      'background-color': css.manual.paper,
      'border-radius': '5px',
      padding: '1px 5px',
   }],
   ['.manual-try', {
      'grid-column': '2',
      'justify-self': 'start',
      cursor: 'pointer',
      'font-family': css.fonts.mono,
      'font-size': '12.5px',
      color: css.manual.ink,
      'background-color': css.manual.paper,
      border: '1px solid ' + css.manual.line,
      'border-radius': '999px',
      padding: '3px 12px',
      transition: 'all .15s',
   }],
   ['.manual-try:hover', {color: css.colors.dmidnight, 'background-color': css.manual.accent, 'border-color': css.manual.accent}],
   ['.manual-mark', {'background-color': css.manual.glow, color: css.manual.ink, 'border-radius': '3px'}],
   ['.manual-empty', {'font-family': css.fonts.serif, 'font-size': '17px', color: css.manual.muted, 'text-align': 'center', padding: '48px 0'}],
   ['.manual-foot', {
      display: 'flex',
      'justify-content': 'space-between',
      padding: '10px 32px',
      'font-size': '12.5px',
      color: css.manual.muted,
      'background-color': css.manual.paper,
      'border-top': '1px solid ' + css.manual.line,
   }],
]

var views = {};

views.value = function (value) {
   if (type (value) === 'array' && dale.stop (value, false, function (v) {return ! inc (['array', 'object'], type (v))}) !== false) return dale.go (value, function (v) {
      return ['span', {class: 'bg-dborder br-pill dfield dib mb1 mr1 ph2 pv1'}, v];
   });
   if (type (value) === 'array' && value.length && dale.stop (value, false, function (v) {return type (v) === 'object'}) !== false) {
      var keys = [];
      dale.go (value, function (v) {
         dale.go (v, function (v2, k) {
            if (! inc (keys, k)) keys.push (k);
         });
      });
      keys.sort (function (a, b) {
         return a.toLowerCase ().localeCompare (b.toLowerCase ());
      });
      return ['table', {class: 'b--dborder ba collapse'}, [
         ['tr', dale.go (keys, function (k) {
            return ['th', {class: 'b--dborder bb dgray fw4 ph2 pv1 tl'}, k];
         })],
         dale.go (value, function (v) {
            return ['tr', dale.go (keys, function (k) {
               return ['td', {class: 'b--dborder bb ph2 pv1 v-top'}, views.value (v [k])];
            })];
         }),
      ]];
   }
   if (type (value) === 'array') return dale.go (value, function (v) {
      return ['div', {class: 'mb1'}, views.value (v)];
   });
   if (type (value) === 'object') return views.value ([value]);
   return ['div', {class: 'text'}, value];
}

// Splits context results into blocks of contiguous logs (overlapping contexts form one block).
// Each log gets a gutter: ● for a match, +n/−n for a log n positions after/before its nearest match.
views.context = function (logs, row) {
   var blocks = [];
   dale.go (logs, function (log, k) {
      var prev = logs [k - 1];
      // Neighbors differ in pos by exactly 1: +1 when newest first, −1 with @old.
      if (! prev || prev.day !== log.day || Math.abs (log.pos - prev.pos) !== 1) blocks.push ([]);
      blocks [blocks.length - 1].push (k);
   });
   return dale.go (blocks, function (block) {
      var hits = dale.fil (block, undefined, function (k) {
         if (logs [k].hit) return logs [k].pos;
      });
      return ['div', {class: 'b--dfield bl bw1 mb4 pl2'}, dale.go (block, function (k) {
         var log = logs [k], label = '';
         if (log.hit) label = '●';
         // A block cut by pagination can have no match on this page: its logs get no label.
         else if (hits.length) {
            var nearest = hits [0];
            dale.go (hits, function (pos) {
               if (Math.abs (pos - log.pos) < Math.abs (nearest - log.pos)) nearest = pos;
            });
            // pos counts from the newest log, so a smaller pos is a later log (in either display order).
            label = (log.pos < nearest ? '+' : '−') + Math.abs (nearest - log.pos);
         }
         return ['div', {class: 'flex' + (log.hit ? '' : ' o-50')}, [
            ['div', {class: (log.hit ? 'dfield' : 'dgray') + ' flex-none pr2 pt2 tr', style: 'width: 4ch'}, label],
            row (log, k),
         ]];
      })];
   });
}

// How many distinct values a list shows before '+N more'.
var VALUES = 20;

// Distinct values (from @values) as pills with their counts. Lists longer than VALUES are cut, with a '+N more' that expands them (and 'less' to fold them back).
// `key` names the list in ['show', 'values'], so each one expands on its own.
views.values = function (values, key, expanded) {
   var shown = expanded ? values : values.slice (0, VALUES);
   var toggle = function (label, value) {
      return ['span', {class: 'dgray dib mb1 pointer pv1 underline', onclick: B.ev ('set', ['show', 'values', key], value)}, label];
   }
   return [
      dale.go (shown, function (pair) {
         return ['span', {class: 'bg-dborder br-pill dfield dib mb1 mr1 ph2 pv1'}, [
            String (pair [0]),
            ['span', {class: 'dgray ml1'}, pair [1]],
         ]];
      }),
      values.length <= VALUES ? '' : (expanded ? toggle ('less', false) : toggle ('+' + (values.length - VALUES) + ' more', true)),
   ];
}

// The graph's values as a table, one row per bucket in the same order as the graph.
// Stacked bars get a column per series (plus a total when there's more than one); a line gets its value and how many logs went into it.
// @values also gets the distinct values themselves, and a first row 'all' with the distinct values across every bucket.
// The table is its own view, so expanding a list of values doesn't redraw the graph.
views.graphTable = function (metric) {
   var data = graphData (metric), line = data.type === 'line', hasValues = !! data.values;
   var headers = [metric.unit].concat (dale.go (data.datasets, function (dataset) {return dataset.label}));
   if (line) headers.push ('logs');
   else if (data.datasets.length > 1) headers.push ('total');
   if (hasValues) headers.push ('values');
   return B.view (['show', 'values'], function (expanded) {
      expanded = expanded || {};
      var row = function (label, values, distinct, k, classes) {
         return ['tr', {class: 'row ' + classes}, [
            ['td', {class: 'nowrap pa2 v-top'}, label],
            dale.go (values, function (value) {
               return ['td', {class: 'pa2 tr v-top'}, value];
            }),
            hasValues ? ['td', {class: 'pa2 v-top'}, views.values (distinct, k, expanded [k])] : '',
         ]];
      }
      return ['div', {class: 'code f6 logs'}, ['table', {class: 'collapse'}, [
         ['tr', dale.go (headers, function (header, k) {
            return ['th', {class: 'b--dborder bb bt dfield fw6 pa2 ' + (k && ! (hasValues && k === headers.length - 1) ? 'tr' : 'tl')}, header];
         })],
         hasValues ? row ('all', [data.all.length, dale.acc (data.n, 0, function (sum, n) {return sum + n})], data.all, 'all', 'b--dfield bb fw6') : '',
         dale.go (data.labels, function (label, k) {
            var values = dale.go (data.datasets, function (dataset) {
               // A gap in a group's line is an empty cell.
               if (line) return dataset.data [k] === null ? '' : round (dataset.data [k]);
               return dataset.data [k];
            });
            if (line) values.push (data.n [k]);
            else if (data.datasets.length > 1) values.push (dale.acc (values, 0, function (sum, value) {return sum + value}));
            return row (label, values, hasValues ? data.values [k] : [], k, k % 2 ? 'stripe' : '');
         }),
      ]]];
   });
}

// *** MANUAL ***

// The query language, as the `? info` popup shows it. Keep it in step with the readme.
// Each entry is [term, explanation, example]: backticks in the explanation mark code, and clicking the example runs it.
var MANUAL = [
   {title: 'Words', items: [
      ['word', 'Any log that contains the word.', 'timeout'],
      ['word other', 'Terms combine with AND: logs that contain both words. Any term mixes with any other.', 'timeout checkout'],
      ['request · Request', 'All-lowercase matches any case. Any uppercase letter makes the word case-sensitive.', 'Error'],
      ['"..."', 'Quotes take symbols literally and keep spaces: `"hello there"`, `"status:500"`, `"@old"` search for that very text.', '"hello there"'],
   ]},
   {title: 'Fields & tags', items: [
      ['field:value', 'The field contains the value. Dots reach nested fields (`cpu.cores`); numbers reach array elements, counting from 1 (`disks.1.free`).', 'path:login'],
      ['tag:value', 'A tag contains the value. Tags take `=`, quotes and commas, just like fields.', 'tag:nginx'],
      ['field=value', 'Exact match, case-sensitive; `field:"value"` is the same. `field="50"` matches both the number 50 and the text "50". Also works with `true` and `null`.', 'code=404'],
      ['field:a,b', 'Any of the values (also with `=`). `a,,b` or `"a,b"` is the literal value `a,b`.', 'tag:nginx code=404,410'],
      ['@has:FIELD', 'The log has the field, even if its value is null.', 'tag:api @not @has:user'],
      ['@show:FIELD,...', 'Show only those fields, in that order (nested ones too). Time and tags are always shown.', 'tag:nginx @show:path,ip'],
   ]},
   {title: 'Numbers', items: [
      ['> >= < <=', 'Compare as numbers when the value is a number, as text otherwise, or when quoted (`ms>"100"`).', 'tag:nginx code>=500'],
   ]},
   {title: 'Logic', items: [
      ['@not TERM', 'Negates the next term.', 'tag:backup @not ok=true'],
      ['A @or B', 'Either the term on the left or the one on the right.', 'level=error @or code>=500'],
   ]},
   {title: 'Time', items: [
      ['@last:N', 'Only the last N days. `@lasty`, `@lastM`, `@lastd`, `@lasth`, `@lastm` and `@lasts` count in years, months, days, hours, minutes and seconds.', 'tag:nginx code>=500 @lasth:1'],
      ['@from:N · @to:N', 'From N days ago, up to N days ago. They take the same units as `@last`.', 'tag:deploy @fromd:14 @tod:7'],
   ]},
   {title: 'Sorting', items: [
      ['@sort:FIELD', 'Largest values of the field first, ties newest first. Logs without the field go last.', '@sort:ms'],
      ['@sortr:FIELD', 'Smallest values first, ties oldest first. Logs without the field still go last.', '@sortr:ms'],
      ['@old', 'Oldest first; the same as `@sortr` without a field.', 'tag:deploy @old'],
   ]},
   {title: 'Context & pages', items: [
      ['@ctx:N', 'N neighboring logs on each side of each match.', 'timeout @ctx:5'],
      ['@page:N', 'The Nth page of results. The arrows next to the count rewrite it for you.', '@page:2'],
   ]},
   {title: 'Graphs', items: [
      ['@count · @count:FIELD', 'How many logs, or how many per value of the field. Every graph is daily, and takes the same units as `@last`: `@counth` is per hour.', 'tag:nginx @count:code @last:7'],
      ['@sum:FIELD', 'Sum of the field.', 'tag:nginx path:/api @sumd:bytes'],
      ['@avg · @min · @max', 'Average, minimum or maximum of the field: `@avg:FIELD`, `@min:FIELD`, `@max:FIELD`.', 'tag:health @maxh:cpu @last:1'],
      ['@pN:FIELD', 'The Nth percentile of the field.', '@p95h:ms @last:1'],
      ['@values · @values:FIELD', 'Distinct values of the field. Without a field, the field names in the matching logs, with how many logs have each: a quick way to see what fields your logs have.', '@values:ip @last:1'],
      ['@group:FIELD,...', 'With any graph, one series per value of the field, or per combination of values with several fields (labelled `a · b`). A missing field shows as `(none)`.', 'tag:nginx @counth @group:path,code'],
   ]},
   {title: 'SQL', items: [
      ['SELECT … · WITH …', 'A query starting with `SELECT` or `WITH` runs as raw SQL. Tick `sql` under the query to see the SQL any query compiles to.'],
   ]},
   {title: 'Recipes', items: [
      ['Failed logins per hour', 'Filters and graphs combine: the graph is drawn over the logs that match.', 'path:login code=401 @counth'],
      ['Server errors by path', 'Server errors per hour, stacked by path.', 'tag:nginx code>=500 @counth @group:path'],
      ['Slowest endpoints today', 'The 95th percentile of response time per hour, one line per path.', '@p95h:ms @group:path @last:1'],
      ['Slow checkouts', 'Slow checkouts per day, over the last month.', 'fn:checkout ms>1000 @countd @last:30'],
      ['Failed SSH logins', 'Failed SSH logins per hour, from system logs.', 'sshd "Failed password" @counth'],
      ['What happened last week', 'Deploys, starts and stops over the last seven days.', 'tag:deploy,start,stop @lastd:7'],
   ]},
];

// Wraps every occurrence of the search words in a highlight. The capturing group makes split keep the matches, at the odd positions.
var highlight = function (text, words) {
   if (! words.length) return text;
   var re = new RegExp ('(' + dale.go (words, function (word) {
      return word.replace (/[.*+?^${}()|[\]\\]/g, '\\$&');
   }).join ('|') + ')', 'gi');
   return dale.go (text.split (re), function (part, k) {
      return k % 2 ? ['span', {class: 'manual-mark'}, part] : part;
   });
}

// An explanation, with its `code` set apart.
var prose = function (text, words) {
   return dale.go (text.split ('`'), function (part, k) {
      return k % 2 ? ['code', {class: 'manual-code'}, highlight (part, words)] : highlight (part, words);
   });
}

views.manual = function () {
   return B.view (['manual', 'open'], function (open) {
      if (! open) return ['div'];
      var all = dale.acc (MANUAL, 0, function (n, section) {return n + section.items.length});
      // A click on the backdrop closes; clicks inside the panel stop before reaching it.
      return ['div', {class: 'manual-backdrop', onclick: B.ev ('set', ['manual', 'open'], false)}, ['div', {class: 'manual', role: 'dialog', 'aria-label': 'Query manual', onclick: 'event.stopPropagation ()'}, [
         ['div', {class: 'manual-head'}, [
            ['div', {class: 'flex items-center justify-between'}, [
               ['span', {class: 'manual-title'}, 'How to ask destek'],
               ['span', {class: 'manual-close', title: 'Close (Esc)', onclick: B.ev ('set', ['manual', 'open'], false)}, '×'],
            ]],
            ['p', {class: 'manual-lede'}, 'Terms combine with AND, and any term mixes with any other. Click an example to run it.'],
            // Outside the view below, so typing doesn't redraw the input.
            ['input', {
               id: 'manual-search',
               class: 'manual-search',
               oninput: B.ev ('set', ['manual', 'search'], {raw: 'this.value'}),
               placeholder: 'Search the manual: count, exact, last week, ssh…',
               value: B.get (['manual', 'search']) || '',
            }],
         ]],
         B.view (['manual', 'search'], function (search) {
            // Every word must appear somewhere in the entry (or in its section's title).
            var words = dale.fil ((search || '').toLowerCase ().split (/\s+/), '', function (word) {return word});
            var shown = 0;
            var sections = dale.fil (MANUAL, undefined, function (section) {
               var items = dale.fil (section.items, undefined, function (item) {
                  var haystack = (section.title + ' ' + item.join (' ')).toLowerCase ();
                  if (dale.stop (words, false, function (word) {return haystack.indexOf (word) !== -1}) !== false) return item;
               });
               shown += items.length;
               if (items.length) return {title: section.title, number: MANUAL.indexOf (section) + 1, items: items};
            });
            return ['div', {class: 'manual-results'}, [
               ['div', {class: 'manual-body'}, sections.length ? dale.go (sections, function (section) {
                  return ['div', [
                     ['div', {class: 'manual-section'}, [['span', {class: 'manual-number'}, section.number], highlight (section.title, words)]],
                     dale.go (section.items, function (item) {
                        return ['div', {class: 'manual-item'}, [
                           ['div', {class: 'manual-term'}, highlight (item [0], words)],
                           ['div', {class: 'manual-text'}, prose (item [1], words)],
                           item [2] ? ['span', {class: 'manual-try', title: 'Run this query', onclick: B.ev ('manual', 'try', item [2])}, ['↳ ', highlight (item [2], words)]] : '',
                        ]];
                     }),
                  ]];
               }) : ['div', {class: 'manual-empty'}, ['Nothing matches “' + search.trim () + '”. Try ', ['code', {class: 'manual-code'}, 'count'], ' or ', ['code', {class: 'manual-code'}, 'time'], '.']]],
               ['div', {class: 'manual-foot'}, [
                  ['span', words.length ? shown + ' of ' + all + ' entries' : all + ' entries'],
                  ['span', 'Esc to close'],
               ]],
            ]];
         }),
      ]]];
   });
}

views.main = function () {
   return ['div', {class: 'pa4 sans-serif'}, [
      ['style', css.style],
      // lith.css can't express @keyframes, so the pending pulse goes in as plain CSS.
      ['style', '@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}.pending{animation:pulse 1s ease-in-out infinite}'],
      // Same for the manual's entrance and its one column on narrow screens.
      ['style', '@keyframes manual-fade{from{opacity:0}}@keyframes manual-rise{from{opacity:0;transform:translateY(14px) scale(.98)}}@media (max-width:600px){.manual-item{grid-template-columns:1fr}.manual-try{grid-column:1}}'],
      B.view ('upload', function (upload) {
         var pending = upload && upload.pending, text, color = 'dgray';
         if (pending) text = 'Adding ' + upload.name + '…', color = 'dfield pending';
         else if (upload) {
            var counts = upload.count === undefined ? '' : upload.count + ' added, ' + upload.duplicates + ' duplicate' + (upload.duplicates === 1 ? '' : 's');
            if (upload.error) text = 'Failed to add ' + upload.name + ' (' + upload.error + ')' + (counts ? ': ' + counts : ''), color = 'dred';
            else text = upload.name + ': ' + counts;
         }
         return ['div', {class: 'flex items-center justify-end mb3'}, [
            text ? ['span', {class: color + ' f6 mr3'}, text] : '',
            ['span', {class: 'b--dborder ba br2 dfield f6 mr2 ph3 pointer pv2', title: 'How to write queries', onclick: B.ev ('set', ['manual', 'open'], true)}, '? info'],
            // The file input stays hidden: the button opens it.
            ['input', {id: 'file', type: 'file', class: 'dn', onchange: B.ev ('upload', 'file', {raw: 'this.files [0]'})}],
            ['span', {class: 'b--dborder ba br2 f6 ph3 pv2 ' + (pending ? 'dborder' : 'dfield pointer'), title: 'Add logs from a file', onclick: pending ? undefined : "document.getElementById ('file').click ()"}, '+ add'],
         ]];
      }),
      B.view ('query', function (query) {
         return ['input', {
            autofocus: true,
            class: 'b--dborder ba bg-dinput br2 code dtext f4 mb3 outline-0 pa3 query w-100',
            oninput: B.ev ('set', 'query'),
            placeholder: 'tag:nginx status:500 "hello there" @ctx:6 — or SELECT ...',
            value: query,
         }];
      }),
      B.view ([['status'], ['page'], ['next'], ['tail'], ['total'], ['show', 'raw'], ['show', 'sql'], ['sql']], function (status, page, next, tail, total, showRaw, showSQL, sql) {
         if (! status) return ['div'];
         if (status.pending) return ['div', {class: 'dfield f5 mb3 pending'}, 'Querying…'];
         var took = ' in ' + status.ms.toLocaleString () + ' ms';
         var box = function (label, title, path, checked) {
            return ['label', {class: 'dgray ml3 pointer', title: title}, [
               ['input', {
                  checked: !! checked,
                  class: 'mr1',
                  onchange: B.ev ('set', path, {raw: 'this.checked'}),
                  type: 'checkbox',
               }],
               label,
            ]];
         }
         // Graphs never show raw, so its checkbox is only for logs.
         var boxes = [
            box ('tail', 'Re-run the query every second', 'tail', tail),
            status.unit ? '' : box ('raw', 'Show each log as it was received', ['show', 'raw'], showRaw),
            box ('sql', 'Show the SQL the query runs as', ['show', 'sql'], showSQL),
         ];
         // The SQL goes on its own line below the checkboxes, wrapped, since it's usually longer than the page is wide.
         var sqlLine = showSQL && sql ? ['div', {class: 'code dtext f6 mt2', style: 'white-space: pre-wrap; word-break: break-all'}, sql] : '';
         // The checkboxes are also shown on errors, so tail can still be turned off when a query fails (and the SQL can be checked).
         if (status.error) return ['div', {class: 'dred f5 mb3'}, ['Failed (' + status.error + ')' + took, boxes, sqlLine]];
         var unit = status.unit || 'result';
         var back = page && ! status.unit ? page - 1 : 0;
         // After the first page, show which results these are: every page before this one was full.
         var text = back
            ? (status.count ? (back * PAGE + 1) + '–' + (back * PAGE + status.count) + ' ' + unit + 's' : 'No results on page ' + page)
            : (status.more ? status.count + '+' : status.count) + ' ' + unit + (status.count === 1 && ! status.more ? '' : 's');
         // Once the count is back: which results these are, out of how many. Until then, `100+` as before.
         if (! status.unit && status.count && (back || status.more) && total !== undefined) text = (back * PAGE + 1) + '–' + (back * PAGE + status.count) + ' of ' + total.toLocaleString () + ' ' + unit + (total === 1 ? '' : 's');
         // Graphs load every page at once, so arrows are only for logs, and only when there's another page.
         var arrow = function (label, enabled, verb) {
            var attributes = {class: 'b--dborder ba br2 ph2 ml2 ' + (enabled ? 'dfield pointer' : 'dborder'), title: verb === 'prev' ? 'Previous page' : 'Next page'};
            if (enabled) attributes.onclick = B.ev ('page', verb);
            return ['span', attributes, label];
         }
         return ['div', {class: 'dgray f5 mb3'}, [
            text + took + ' · ' + size (status.bytes),
            ! status.unit && (back || next) ? [arrow ('←', back > 0, 'prev'), arrow ('→', !! next, 'next')] : '',
            boxes,
            sqlLine,
         ]];
      }),
      B.view ([['error'], ['metric']], function (error, metric) {
         if (error || ! metric) return ['div'];
         if (dale.stop (metric.rows, true, function (row) {return row.n > 0}) !== true) return ['div', {class: 'dgray'}, 'No results'];
         return ['div', [
            ['div', {class: 'mb3', style: 'height: 360px; position: relative'}, ['canvas', {id: 'graph'}]],
            views.graphTable (metric),
         ]];
      }),
      B.view ([['error'], ['logs'], ['show', 'raw'], ['metric']], function (error, logs, showRaw, metric) {
         // The fields of @show, set with the logs so that they change together.
         var only = B.get ('only');
         if (type (only) !== 'array') only = undefined;
         if (error) return ['pre', {class: 'dred f6'}, error];
         if (metric) return ['div'];
         if (! logs || ! logs.length) return ['div', {class: 'dgray'}, 'No results'];
         // The rows only have raw when the raw checkbox is on.
         var hasRaw = showRaw && inc (dale.keys (logs [0]), 'raw');
         // Context queries (@ctx:N) mark matches with `hit` and give each log its `pos` in the day.
         var hasCtx = inc (dale.keys (logs [0]), 'near');
         var columns = dale.fil (dale.keys (logs [0]), undefined, function (column) {
            if (! inc (['day', 'fields', 'id', 'raw'].concat (hasCtx ? ['hit', 'near', 'pos'] : []), column)) return column;
         });
         var fields = dale.go (logs, function (log) {
            var parsed = type (log.fields) === 'string' ? teishi.parse (log.fields) : log.fields;
            return type (parsed) === 'object' ? parsed : {};
         });
         var cell = function (column, value) {
            if (column === 't') {
               var date = new Date (value);
               // toISOString is always UTC: yyyy-mm-ddThh:mm:ss.mmmZ
               var iso = isNaN (date.getTime ()) ? '' : date.toISOString ();
               return ['td', {class: 'nowrap pa2 v-top', title: value}, [
                  ago (value),
                  iso ? [['br'], ['span', {class: 'dgray f6'}, iso.slice (0, 10)], ['br'], ['span', {class: 'dgray f6'}, iso.slice (11, 23)]] : [],
               ]];
            }
            if (column === 'tags' && type (value) === 'string' && type (teishi.parse (value)) === 'array') value = teishi.parse (value);
            return ['td', {class: 'pa2 v-top'}, views.value (value)];
         }
         // A field name reaches into nested objects and arrays as in queries: `cpu.cores`, `disks.1.free`.
         var get = function (fields, field) {
            return dale.acc (field.split ('.'), fields, function (value, key) {
               if (type (value) === 'array' && /^[1-9]\d*$/.test (key)) return value [Number (key) - 1];
               if (type (value) === 'object') return value [key];
            });
         }
         var row = function (log, k) {
            var fieldColumns = only || dale.keys (fields [k]).sort (function (a, b) {
               return a.toLowerCase ().localeCompare (b.toLowerCase ());
            });
            return ['table', {class: 'collapse mb2' + (k % 2 ? ' stripe' : '')}, [
               ['tr', dale.go (columns.concat (fieldColumns, showRaw && hasRaw ? ['raw'] : []), function (column) {
                  return ['th', {class: 'b--dborder bb bt dfield fw6 pa2 tl'}, column];
               })],
               ['tr', {class: 'row'}, [
                  dale.go (columns, function (column) {
                     return cell (column, log [column]);
                  }),
                  dale.go (fieldColumns, function (column) {
                     return cell (undefined, only ? get (fields [k], column) : fields [k] [column]);
                  }),
                  showRaw && hasRaw ? cell ('raw', log.raw) : '',
               ]],
            ]];
         }
         return ['div', {class: 'code f6 logs'}, hasCtx ? views.context (logs, row) : dale.go (logs, row)];
      }),
      views.manual (),
   ]];
}

// *** ENTRYPOINT ***

B.mount ('body', views.main);
B.call ('read', 'hash');
