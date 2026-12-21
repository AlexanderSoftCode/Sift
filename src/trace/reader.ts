import { LogRecord } from "./schema";

export async function readLog(path: string) {
  const bytes = await Bun.file(path).bytes();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const records: LogRecord[] = [];
  let start = 0;
  for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
    const line = records.length + 1;
    try {
      const text = decoder.decode(bytes.subarray(start, end));
      const record = LogRecord.parse(JSON.parse(text));
      if (record.seq !== line) throw new Error("unexpected sequence number");
      records.push(record);
    } catch (cause) {
      throw new Error(`invalid event log at line ${line}`, { cause });
    }
    start = end + 1;
  }
  const warning = start < bytes.length ? "incomplete final event log line ignored" : undefined;
  return { records, warning };
}
