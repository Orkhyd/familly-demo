import initSqlJs from "sql.js";

type SqlJsStatic = initSqlJs.SqlJsStatic;
type SqlJsDatabase = initSqlJs.Database;
type SqlJsStatement = initSqlJs.Statement;
type SqlValue = initSqlJs.SqlValue;

export interface InitSqliteOptions {
  wasmUrl?: string;
  wasmBinary?: ArrayBuffer | Uint8Array;
}

export interface DatabaseOptions {
  readonly?: boolean | undefined;
  create?: boolean | undefined;
  readwrite?: boolean | undefined;
  safeIntegers?: boolean | undefined;
  strict?: boolean | undefined;
}

export interface Changes {
  changes: number;
  lastInsertRowid: number | bigint;
}

type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

type BindingValue = string | bigint | TypedArray | ArrayBufferLike | number | boolean | null;

export type SQLQueryBindings = BindingValue | Record<string, BindingValue>;

type ParamList<P> = P extends SQLQueryBindings[] ? P : [P];

export type SQLRow = Array<string | bigint | number | Uint8Array | null>;

export interface TransactionFunction<A extends unknown[], T> {
  (...args: A): T;
  deferred: (...args: A) => T;
  immediate: (...args: A) => T;
  exclusive: (...args: A) => T;
}

export const constants = {
  SQLITE_OPEN_READONLY: 0x00000001,
  SQLITE_OPEN_READWRITE: 0x00000002,
  SQLITE_OPEN_CREATE: 0x00000004,
} as const;

const BINDING_TYPE_ERROR = "Binding expected string, TypedArray, boolean, number, bigint or null";
const MAX_QUERY_CACHE_SIZE = 20;
const LONE_SURROGATE = /[\ud800-\udfff]/;
const LONE_SURROGATES = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export class SQLiteError extends Error {
  readonly code: string;
  readonly errno: number;
  readonly byteOffset: number;

  constructor(message: string, code = "SQLITE_ERROR", errno = 1, byteOffset = -1) {
    super(message);
    this.name = "SQLiteError";
    this.code = code;
    this.errno = errno;
    this.byteOffset = byteOffset;
  }
}

let sqlJs: SqlJsStatic | null = null;
let initPromise: Promise<void> | null = null;

export function initSqlite(opts: InitSqliteOptions = {}): Promise<void> {
  if (!initPromise) {
    const config: initSqlJs.SqlJsConfig = { useOldExtensionFunctions: false };
    if (opts.wasmBinary) {
      config.wasmBinary = (
        opts.wasmBinary instanceof Uint8Array
          ? opts.wasmBinary.buffer.slice(
              opts.wasmBinary.byteOffset,
              opts.wasmBinary.byteOffset + opts.wasmBinary.byteLength,
            )
          : opts.wasmBinary
      ) as ArrayBuffer;
    }
    const wasmUrl = opts.wasmUrl;
    if (wasmUrl) {
      config.locateFile = () => wasmUrl;
    }
    initPromise = initSqlJs(config).then(
      (mod) => {
        sqlJs = mod;
      },
      (error: unknown) => {
        initPromise = null;
        throw error;
      },
    );
  }
  return initPromise;
}

interface ParamInfo {
  count: number;
  names: Array<string | null>;
}

function isIdChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

function scanVariable(sql: string, start: number): number {
  let i = start + 1;
  let n = 0;
  while (i < sql.length) {
    const code = sql.charCodeAt(i);
    if (isIdChar(code)) {
      n += 1;
      i += 1;
    } else if (sql[i] === "(" && n > 0) {
      i += 1;
      while (i < sql.length && !/\s|\)/.test(sql[i] ?? "")) {
        i += 1;
      }
      if (sql[i] !== ")") {
        return -1;
      }
      i += 1;
      break;
    } else if (sql[i] === ":" && sql[i + 1] === ":") {
      i += 2;
    } else {
      break;
    }
  }
  return n === 0 ? -1 : i;
}

export function scanParams(sql: string): ParamInfo {
  const names: Array<string | null> = [];
  const byName = new Map<string, number>();
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i] ?? "";
    const code = sql.charCodeAt(i);
    if (c === ";") {
      break;
    }
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuoted(sql, i, c);
    } else if (c === "[") {
      const end = sql.indexOf("]", i + 1);
      i = end < 0 ? n : end + 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === "?") {
      let j = i + 1;
      while (j < n && sql.charCodeAt(j) >= 48 && sql.charCodeAt(j) <= 57) {
        j += 1;
      }
      if (j === i + 1) {
        names.push(null);
      } else {
        const num = Number.parseInt(sql.slice(i + 1, j), 10);
        while (names.length < num) {
          names.push(null);
        }
        if (names[num - 1] === null) {
          names[num - 1] = sql.slice(i, j);
        }
      }
      i = j;
    } else if (c === ":" || c === "@" || c === "$") {
      const end = scanVariable(sql, i);
      if (end < 0) {
        i += 1;
      } else {
        const name = sql.slice(i, end);
        if (!byName.has(name)) {
          names.push(name);
          byName.set(name, names.length);
        }
        i = end;
      }
    } else if (isIdChar(code)) {
      i += 1;
      while (i < n && isIdChar(sql.charCodeAt(i))) {
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return { count: names.length, names };
}

function toSqlValue(value: unknown): SqlValue {
  if (value === null || value === undefined) {
    return null;
  }
  switch (typeof value) {
    case "string":
      return LONE_SURROGATE.test(value) ? value.replace(LONE_SURROGATES, "\ufffd") : value;
    case "number":
      return value;
    case "boolean":
      return value ? 1 : 0;
    case "bigint": {
      const wrapped = BigInt.asIntN(64, value);
      const asNumber = Number(wrapped);
      return Number.isSafeInteger(asNumber) ? asNumber : wrapped.toString();
    }
    case "object": {
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      if (
        value instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
      ) {
        return new Uint8Array(value);
      }
      throw new TypeError(BINDING_TYPE_ERROR);
    }
    default:
      throw new TypeError(BINDING_TYPE_ERROR);
  }
}

function isNamedObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function buildBindings(args: unknown[], info: ParamInfo, strict: boolean): SqlValue[] | null {
  if (args.length === 0 || info.count === 0) {
    return null;
  }
  const first = args[0];
  if (isNamedObject(first)) {
    const values: SqlValue[] = [];
    for (let i = 0; i < info.count; i += 1) {
      const name = info.names[i] ?? null;
      let found = false;
      let raw: unknown;
      let label = `?${i + 1}`;
      if (name !== null) {
        const prefixed = name[0] === "$" || name[0] === ":" || name[0] === "@";
        const bare = prefixed ? name.slice(1) : name;
        label = bare;
        const order = strict && prefixed ? [bare, name] : [name, bare];
        const key = order.find((candidate) => Object.hasOwn(first, candidate));
        if (key !== undefined) {
          found = true;
          raw = first[key];
        }
      }
      if (!found) {
        if (strict) {
          throw new Error(`Missing parameter "${label}"`);
        }
        values.push(null);
        continue;
      }
      values.push(toSqlValue(raw));
    }
    return values;
  }
  const list = Array.isArray(first) ? first : args;
  if (list.length === 0) {
    return null;
  }
  if (list.length !== info.count) {
    throw new Error(`SQLite query expected ${info.count} values, received ${list.length}`);
  }
  return list.map(toSqlValue);
}

function classify(message: string): { code: string; errno: number } {
  if (message.startsWith("UNIQUE constraint failed")) {
    return { code: "SQLITE_CONSTRAINT_UNIQUE", errno: 2067 };
  }
  if (message.startsWith("NOT NULL constraint failed")) {
    return { code: "SQLITE_CONSTRAINT_NOTNULL", errno: 1299 };
  }
  if (message.startsWith("FOREIGN KEY constraint failed")) {
    return { code: "SQLITE_CONSTRAINT_FOREIGNKEY", errno: 787 };
  }
  if (message.startsWith("CHECK constraint failed")) {
    return { code: "SQLITE_CONSTRAINT_CHECK", errno: 275 };
  }
  if (message.includes("constraint failed")) {
    return { code: "SQLITE_CONSTRAINT", errno: 19 };
  }
  if (message === "attempt to write a readonly database") {
    return { code: "SQLITE_READONLY", errno: 8 };
  }
  if (message === "file is not a database") {
    return { code: "SQLITE_NOTADB", errno: 26 };
  }
  return { code: "SQLITE_ERROR", errno: 1 };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function scalar(stmt: SqlJsStatement): number {
  try {
    stmt.step();
    const value = stmt.get()[0];
    return typeof value === "number" ? value : Number(value ?? 0);
  } finally {
    stmt.reset();
  }
}

function toRow(names: string[], values: SqlValue[]): Record<string, SqlValue> {
  return Object.fromEntries(names.map((name, i) => [name, values[i] ?? null]));
}

class Core {
  raw: SqlJsDatabase;
  closed = false;
  readonly strict: boolean;
  readonly readonlyDb: boolean;
  private totalStmt: SqlJsStatement | null = null;
  private rowidStmt: SqlJsStatement | null = null;
  private spCounter = 0;
  readonly registry = new FinalizationRegistry<SqlJsStatement>((stmt) => {
    try {
      stmt.free();
    } catch {
      return;
    }
  });

  constructor(raw: SqlJsDatabase, strict: boolean, readonlyDb: boolean) {
    this.raw = raw;
    this.strict = strict;
    this.readonlyDb = readonlyDb;
  }

  applyReadonly(): void {
    if (this.readonlyDb) {
      this.call(() => this.raw.run("PRAGMA query_only = ON"));
    }
  }

  assertOpen(): void {
    if (this.closed) {
      throw new Error("Database has closed");
    }
  }

  call<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      throw this.mapError(error);
    }
  }

  mapError(error: unknown): Error {
    if (typeof error === "string") {
      return error === "Nothing to prepare"
        ? new RangeError("Invalid SQL statement")
        : new Error(error);
    }
    if (!(error instanceof Error) || error instanceof SQLiteError) {
      return error instanceof Error ? error : new Error(String(error));
    }
    const { code, errno } = classify(error.message);
    if (errno === 2067 && this.isPrimaryKeyViolation(error.message)) {
      return new SQLiteError(error.message, "SQLITE_CONSTRAINT_PRIMARYKEY", 1555);
    }
    return new SQLiteError(error.message, code, errno);
  }

  private isPrimaryKeyViolation(message: string): boolean {
    try {
      const cols = message
        .slice("UNIQUE constraint failed: ".length)
        .split(", ")
        .map((part) => {
          const dot = part.indexOf(".");
          return { table: part.slice(0, dot), column: part.slice(dot + 1) };
        });
      const table = cols[0]?.table;
      if (!table || cols.some((c) => c.table !== table)) {
        return false;
      }
      const info = this.raw.exec(`PRAGMA table_info(${quoteIdent(table)})`)[0];
      if (!info) {
        return false;
      }
      const nameIdx = info.columns.indexOf("name");
      const pkIdx = info.columns.indexOf("pk");
      const pkCols = info.values.filter((row) => Number(row[pkIdx]) > 0).map((row) => row[nameIdx]);
      return pkCols.length === cols.length && cols.every((c) => pkCols.includes(c.column));
    } catch {
      return false;
    }
  }

  prepareRaw(sql: string): SqlJsStatement {
    this.assertOpen();
    if (sql === "") {
      throw new Error("SQL query cannot be empty.");
    }
    return this.call(() => this.raw.prepare(sql));
  }

  totalChanges(): number {
    this.totalStmt ??= this.raw.prepare("SELECT total_changes()");
    return scalar(this.totalStmt);
  }

  lastRowid(): number {
    this.rowidStmt ??= this.raw.prepare("SELECT last_insert_rowid()");
    return scalar(this.rowidStmt);
  }

  stepToEnd(stmt: SqlJsStatement): number {
    const before = this.totalChanges();
    this.call(() => {
      while (stmt.step()) {}
    });
    return this.totalChanges() === before ? 0 : this.raw.getRowsModified();
  }

  inTransaction(): boolean {
    this.assertOpen();
    try {
      this.raw.run("BEGIN");
    } catch {
      return true;
    }
    this.raw.run("COMMIT");
    return false;
  }

  exec(sql: string): void {
    this.call(() => this.raw.run(sql));
  }

  nextSavepoint(): string {
    this.spCounter += 1;
    return `shim_sp_${this.spCounter}`;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.totalStmt = null;
    this.rowidStmt = null;
    this.raw.close();
  }
}

export class Statement<
  ReturnType = unknown,
  ParamsType extends SQLQueryBindings[] = SQLQueryBindings[],
> {
  readonly #core: Core;
  readonly #sql: string;
  readonly #raw: SqlJsStatement;
  readonly #info: ParamInfo;
  #bound: SqlValue[] | null = null;
  #finalized = false;

  constructor(core: Core, sql: string, raw: SqlJsStatement) {
    this.#core = core;
    this.#sql = sql;
    this.#raw = raw;
    this.#info = scanParams(sql);
    core.registry.register(this, raw, this);
  }

  get isFinalized(): boolean {
    return this.#finalized || this.#core.closed;
  }

  get paramsCount(): number {
    return this.#info.count;
  }

  get columnNames(): string[] {
    this.#assertUsable();
    return this.#core.call(() => this.#raw.getColumnNames());
  }

  #assertUsable(): void {
    this.#core.assertOpen();
    if (this.#finalized) {
      throw new Error("Statement has finalized");
    }
  }

  #begin(args: unknown[]): void {
    this.#assertUsable();
    const values = buildBindings(args, this.#info, this.#core.strict);
    if (values) {
      this.#bound = values;
    }
    const bound = this.#bound;
    this.#core.call(() => {
      if (bound) {
        this.#raw.bind(bound);
      } else {
        this.#raw.reset();
      }
    });
  }

  #end(): void {
    if (!this.#core.closed && !this.#finalized) {
      this.#raw.reset();
    }
  }

  all(...params: ParamsType): ReturnType[] {
    this.#begin(params);
    try {
      const names = this.#raw.getColumnNames();
      const rows: ReturnType[] = [];
      while (this.#core.call(() => this.#raw.step())) {
        rows.push(toRow(names, this.#raw.get()) as ReturnType);
      }
      return rows;
    } finally {
      this.#end();
    }
  }

  get(...params: ParamsType): ReturnType | null {
    this.#begin(params);
    try {
      if (!this.#core.call(() => this.#raw.step())) {
        return null;
      }
      return toRow(this.#raw.getColumnNames(), this.#raw.get()) as ReturnType;
    } finally {
      this.#end();
    }
  }

  values(...params: ParamsType): SQLRow[] {
    this.#begin(params);
    try {
      const rows: SQLRow[] = [];
      while (this.#core.call(() => this.#raw.step())) {
        rows.push(this.#raw.get() as SQLRow);
      }
      return rows;
    } finally {
      this.#end();
    }
  }

  run(...params: ParamsType): Changes {
    this.#begin(params);
    try {
      const changes = this.#core.stepToEnd(this.#raw);
      return { changes, lastInsertRowid: this.#core.lastRowid() };
    } finally {
      this.#end();
    }
  }

  *iterate(...params: ParamsType): IterableIterator<ReturnType> {
    this.#begin(params);
    try {
      const names = this.#raw.getColumnNames();
      while (this.#core.call(() => this.#raw.step())) {
        yield toRow(names, this.#raw.get()) as ReturnType;
      }
    } finally {
      this.#end();
    }
  }

  [Symbol.iterator](): IterableIterator<ReturnType> {
    return this.iterate(...([] as unknown as ParamsType));
  }

  finalize(): void {
    if (this.#finalized) {
      return;
    }
    this.#finalized = true;
    this.#core.registry.unregister(this);
    if (!this.#core.closed) {
      this.#raw.free();
    }
  }

  toString(): string {
    return this.#sql;
  }

  toJSON(): { sql: string; isFinalized: boolean; paramsCount: number; columnNames: string[] } {
    return {
      sql: this.#sql,
      isFinalized: this.isFinalized,
      paramsCount: this.#info.count,
      columnNames: this.isFinalized ? [] : this.columnNames,
    };
  }
}

function toBytes(data: unknown): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (
    data instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== "undefined" && data instanceof SharedArrayBuffer)
  ) {
    return new Uint8Array(data);
  }
  throw new TypeError("Expected a TypedArray or ArrayBuffer");
}

function requireSqlJs(): SqlJsStatic {
  if (!sqlJs) {
    throw new Error("SQLite is not initialised: await initSqlite() before creating a Database");
  }
  return sqlJs;
}

interface ResolvedOptions {
  strict: boolean;
  readonly: boolean;
}

function resolveOptions(options: number | DatabaseOptions | boolean | undefined): ResolvedOptions {
  if (typeof options === "number") {
    const readOnly =
      (options & constants.SQLITE_OPEN_READONLY) !== 0 &&
      (options & constants.SQLITE_OPEN_READWRITE) === 0;
    return { strict: false, readonly: readOnly };
  }
  if (typeof options === "boolean") {
    return { strict: false, readonly: options };
  }
  if (options?.safeIntegers) {
    throw new Error("safeIntegers is not supported by the sql.js shim");
  }
  return { strict: options?.strict === true, readonly: options?.readonly === true };
}

let adoptedCore: Core | null = null;

export class Database {
  static MAX_QUERY_CACHE_SIZE = MAX_QUERY_CACHE_SIZE;

  readonly filename: string;
  readonly #core: Core;
  readonly #cache = new Map<string, Statement>();

  constructor(filename = ":memory:", options?: number | DatabaseOptions) {
    const adopted = adoptedCore;
    adoptedCore = null;
    if (adopted) {
      this.filename = ":memory:";
      this.#core = adopted;
      return;
    }
    const sql = requireSqlJs();
    const resolved = resolveOptions(options);
    if (resolved.readonly && (filename === ":memory:" || filename === "")) {
      throw new Error("Cannot open an anonymous database in read-only mode.");
    }
    this.filename = filename;
    this.#core = new Core(new sql.Database(), resolved.strict, resolved.readonly);
    this.#core.applyReadonly();
  }

  static open(filename: string, options?: number | DatabaseOptions): Database {
    return new Database(filename, options);
  }

  static deserialize(
    serialized: TypedArray | ArrayBufferLike,
    options?: boolean | Pick<DatabaseOptions, "readonly" | "strict" | "safeIntegers">,
  ): Database {
    const sql = requireSqlJs();
    const resolved = resolveOptions(options);
    const bytes = toBytes(serialized);
    if (bytes.byteLength === 0) {
      throw new Error("ArrayBuffer must not be empty");
    }
    const core = new Core(new sql.Database(bytes), resolved.strict, resolved.readonly);
    core.applyReadonly();
    adoptedCore = core;
    return new Database();
  }

  get inTransaction(): boolean {
    return this.#core.inTransaction();
  }

  query<
    ReturnType = unknown,
    ParamsType extends SQLQueryBindings | SQLQueryBindings[] = SQLQueryBindings[],
  >(sql: string): Statement<ReturnType, ParamList<ParamsType>> {
    this.#assertOpen();
    const cached = this.#cache.get(sql);
    if (cached && !cached.isFinalized) {
      this.#cache.delete(sql);
      this.#cache.set(sql, cached);
      return cached as Statement<ReturnType, ParamList<ParamsType>>;
    }
    this.#cache.delete(sql);
    const stmt = this.prepare<ReturnType, ParamsType>(sql);
    this.#cache.set(sql, stmt as Statement);
    if (this.#cache.size > Database.MAX_QUERY_CACHE_SIZE) {
      const oldest = this.#cache.keys().next();
      if (!oldest.done) {
        this.#cache.delete(oldest.value);
      }
    }
    return stmt;
  }

  prepare<
    ReturnType = unknown,
    ParamsType extends SQLQueryBindings | SQLQueryBindings[] = SQLQueryBindings[],
  >(sql: string): Statement<ReturnType, ParamList<ParamsType>> {
    this.#assertOpen();
    return new Statement<ReturnType, ParamList<ParamsType>>(
      this.#core,
      sql,
      this.#core.prepareRaw(sql),
    );
  }

  clearQueryCache(): void {
    for (const stmt of this.#cache.values()) {
      stmt.finalize();
    }
    this.#cache.clear();
  }

  run(sql: string, ...bindings: Array<SQLQueryBindings | SQLQueryBindings[]>): Changes {
    this.#assertOpen();
    if (sql === "") {
      throw new Error("SQL string mustn't be blank");
    }
    const core = this.#core;
    const values = buildBindings(bindings, scanParams(sql), core.strict);
    let changes = 0;
    let executed = 0;
    try {
      for (const stmt of core.raw.iterateStatements(sql)) {
        if (executed === 0 && values) {
          stmt.bind(values);
        }
        executed += 1;
        changes += core.stepToEnd(stmt);
      }
    } catch (error) {
      throw core.mapError(error);
    }
    if (executed === 0) {
      throw new Error("Query contained no valid SQL statement; likely empty query.");
    }
    return { changes, lastInsertRowid: core.lastRowid() };
  }

  exec(sql: string, ...bindings: Array<SQLQueryBindings | SQLQueryBindings[]>): Changes {
    return this.run(sql, ...bindings);
  }

  transaction<A extends unknown[], T>(fn: (...args: A) => T): TransactionFunction<A, T> {
    const make =
      (begin: string) =>
      (...args: A): T => {
        const core = this.#core;
        const nested = core.inTransaction();
        const savepoint = nested ? core.nextSavepoint() : "";
        core.exec(nested ? `SAVEPOINT ${savepoint}` : begin);
        try {
          const result = fn(...args);
          core.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
          return result;
        } catch (error) {
          if (core.inTransaction()) {
            if (nested) {
              core.exec(`ROLLBACK TO ${savepoint}`);
              core.exec(`RELEASE ${savepoint}`);
            } else {
              core.exec("ROLLBACK");
            }
          }
          throw error;
        }
      };
    return Object.assign(make("BEGIN"), {
      deferred: make("BEGIN DEFERRED"),
      immediate: make("BEGIN IMMEDIATE"),
      exclusive: make("BEGIN EXCLUSIVE"),
    });
  }

  serialize(): Uint8Array {
    this.#assertOpen();
    if (this.#core.inTransaction()) {
      throw new Error("serialize() is not supported inside a transaction by the sql.js shim");
    }
    return this.#core.call(() => this.#core.raw.export());
  }

  close(_throwOnError?: boolean): void {
    this.#cache.clear();
    this.#core.close();
  }

  #assertOpen(): void {
    if (this.#core.closed) {
      throw new RangeError("Cannot use a closed database");
    }
  }
}
