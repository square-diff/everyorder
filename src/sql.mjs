// Just enough SQL reading to know which statements can affect each other.
// When unsure it says "write": that costs extra runs but never hides a race.

const LITERALS = /--[^\n]*|\/\*[\s\S]*?\*\/|\$(\w*)\$[\s\S]*?\$\1\$|\be'(?:\\.|''|[^'\\])*'|'(?:''|[^'])*'/gi
export const scrub = sql => sql.replace(LITERALS, m => (/^(--|\/\*)/.test(m) ? ' ' : "''"))
const statements = sql => scrub(sql).toLowerCase().split(';').map(s => s.trim()).filter(Boolean)

// Words that may come before "(" without being a function that could change something.
const HARMLESS = new Set(`in exists any all some values and or not as on using over filter select from where join
lateral union except intersect by when then else case between like ilike is array within limit offset having distinct row
count sum min max avg coalesce nullif greatest least lower upper length trim substring substr replace concat concat_ws
round floor ceil ceiling abs mod now date_trunc date_part extract to_char to_date to_timestamp age cast json_agg
jsonb_agg json_build_object jsonb_build_object row_to_json to_json to_jsonb array_agg string_agg bool_and bool_or every
unnest cardinality array_length row_number rank dense_rank lag lead first_value last_value numeric decimal varchar char
bit time timestamp timestamptz interval float`.split(/\s+/))
const CATALOG = /\bpg_(catalog|type|namespace|class|attribute|range|enum|settings|index|constraint|advisory_unlock_all)\b|\binformation_schema\b|\b(version|current_setting|set_config|current_schema|current_database)\s*\(/

function kindOf(s) {
  if (/^(begin|start|set|show|reset|deallocate|discard|savepoint|release|prepare|listen|unlisten|close)\b/.test(s)) return 'none'
  if (/^(commit|end|rollback|abort)\b/.test(s)) return /^rollback\s+(work\s+|transaction\s+)?to\b/.test(s) ? 'write' : 'end'
  if (!/^\(*\s*(select|with|values|table)\b/.test(s)) return 'write'
  if (/\b(insert|update|delete|merge|into)\b|\bfor\s+(no\s+key\s+update|key\s+share|share)\b/.test(s)) return 'write'
  if (CATALOG.test(s)) return 'none'
  if (/"\s*\(/.test(s) || [...s.matchAll(/([a-z_][\w.]*)\s*\(/g)].some(m => !HARMLESS.has(m[1]))) return 'write'
  return /\bfrom\b|^table\b/.test(s) ? 'read' : 'none'
}

/** The strongest effect in a batch: none < read < end < write. */
export function classify(sqls) {
  const kinds = sqls.flatMap(statements).map(kindOf)
  return ['write', 'end', 'read'].find(k => kinds.includes(k)) ?? 'none'
}
export const setsIsolation = sqls => sqls.some(s => /\bisolation\s+level\b|\b(default_)?transaction_isolation\b/i.test(scrub(s)))
export const isSessionSet = sql => /^\s*(set|reset|prepare|listen)\s+(?!local\b|transaction\b|constraints\b)/i.test(sql)

/** Row-locking version of a plain read, or null when it cannot be one. */
export function withRowLock(sql) {
  const list = statements(sql)
  if (list.length !== 1 || !/^select\b/.test(list[0]) || kindOf(list[0]) !== 'read') return null
  if (/\b(group\s+by|distinct|union|except|intersect|having)\b|\b(count|sum|min|max|avg|exists|array_agg|json_agg|jsonb_agg|string_agg|bool_and|bool_or|every)\s*\(/.test(list[0])) return null
  return sql.replace(/[\s;]*$/, '') + '\nFOR UPDATE'
}
export const oneLine = sql => sql.replace(/\s+/g, ' ').trim()
