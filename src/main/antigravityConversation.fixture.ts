import { utimesSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';

/*
 * Real agy blobs cut down to the fields Spillway reads, with those fields' wire bytes unchanged. Prompts and tool arguments are
 * dropped; comments give decoded values.
 */
export const STEP_BLOBS = {
  /** USER_INPUT, DONE, source USER_EXPLICIT. */
  userInput: { type: 14, status: 3, metadata: '0a0b08def19cd80610d0ebe61c1804420b08dff19cd806108896ab0782020b08dff19cd80610c8f6c406' },
  /** PLANNER_RESPONSE, DONE: model 1532, input 4697, output 592, cache read 97932, thinking 215, visible 377; created 2026-11-25T19:27:37Z. */
  planner: { type: 15, status: 3, metadata: '0a0c08a9ed9cd80610d8f5959e021802320c08aded9cd806109c97cae4023a0c08b0ed9cd8061094d6c4ca02420c08b0ed9cd8061094d6c4ca024a1308fc0b10d92418d004288cfd0548d70150f90282020c08b0ed9cd8061094d6c4ca02' },
  /** GENERIC tool run_command, DONE: started 1795634864.7088533, completed 1795634881.236379. */
  toolDone: { type: 132, status: 3, metadata: '0a0c08aeed9cd80610c0bbbafd02180222270a1863616c6c5f37353738393030393839373532373239343236120b72756e5f636f6d6d616e64320c08b0ed9cd80610d4dcd3ce023a0c08b0ed9cd80610d4dcd3ce02420b08c1ed9cd80610f8b6db7082020c08b0ed9cd80610b4fc80d202' },
  /** GENERIC tool read_file, ERROR "file does not exist": started 1795634945.4193393, completed 1795634945.4239609. */
  toolError: { type: 132, status: 7, metadata: '0a0c0880ee9cd80610ec8bc1d401180222260a1963616c6c5f31313338323437373134333438393438353635371209726561645f66696c65320c0881ee9cd80610b0ec82b4013a0c0881ee9cd80610b0ec82b401420c0881ee9cd80610c4c294ca0182020c0881ee9cd80610a4b8fac701', error: '121366696c6520646f6573206e6f74206578697374' },
  /** GENERIC tool delegate_task, INVALID (unknown tool): no started_at; created 1795937798.5889023, completed 1795937816.7773835. */
  toolInvalid: { type: 132, status: 4, metadata: '0a0c0886acafd806109cdfe79802180222280a1763616c6c5f353135373631333935383935353338333136120d64656c65676174655f7461736b320c0898acafd80610ccdcd7f2023a0c0898acafd80610ccdcd7f202420c0898acafd80610ccdcd7f202', error: '1230756e6b6e6f776e20746f6f6c3a202264656c65676174655f7461736b2220e2809420636865636b207370656c6c696e67' },
  /** PLANNER_RESPONSE, CANCELED: model 1532, input 3010, output 667, cache read 471425, thinking 667, no visible output; created 2026-11-24T21:17:27Z. */
  canceled: { type: 15, status: 6, metadata: '0a0b08e7fd97d8061098bed24c1802320c08ebfd97d80610d8cfad81033a0c08f4fd97d80610c4e4fcff02420c08f4fd97d80610c4e4fcff024a1008fc0b10c217189b052881e31c489b0582020c08f4fd97d80610c4e4fcff02' },
  /** PLANNER_RESPONSE, DONE: model 1532, input 5418, output 692, cache read 102630, thinking 323, visible 369; created 2026-11-25T19:27:55Z. */
  planner2: { type: 15, status: 3, metadata: '0a0c08bbed9cd80610dcb7bac6011802320c08bfed9cd80610ccceaea0023a0c08c3ed9cd80610e492d2cc01420c08c3ed9cd80610e492d2cc014a1308fc0b10aa2a18b40528e6a10648c30250f10282020c08c3ed9cd80610e492d2cc01' },
  /** CHECKPOINT, DONE: model 1532, input 2518, output 3753, cache read 440290, thinking 42, visible 3711; created 2026-11-25T20:01:06Z, completed 1795636895.955231. */
  checkpoint: { type: 23, status: 3, metadata: '0a0c0882fd9cd80610b4db9ab1031805420c089ffd9cd8061098d6bec7034a1208fc0b10d61318a91d28e2ef1a482a50ff1c82020c0882fd9cd80610b4db9ab103' },
} as const;
export type StepBlob = keyof typeof STEP_BLOBS;

/** ExecutorMetadata reduced to cascade_config.planner_config {plan_model 1532, model_name "gemini-4-neon-high"}. */
export const EXECUTOR_BLOB = '521a0a1808fc0be2011267656d696e692d342d6e656f6e2d68696768';
/** CortexTrajectoryMetadata {workspaces[0].workspace_folder_absolute_uri, workspace_uris[0]}, with a neutral folder. */
export const TRAJECTORY_BLOB = '0a200a1e66696c653a2f2f2f453a2f776f726b2f6578616d706c652532307265706f3a1e66696c653a2f2f2f453a2f776f726b2f6578616d706c652532307265706f';
export const WORKSPACE_URI = 'file:///E:/work/example%20repo';

/** agy's schema for the tables Spillway reads. */
const SCHEMA = `
CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false,
  metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));
CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id));`;

export interface FixtureStep { idx: number; blob: StepBlob; status?: number; metadata?: Buffer | null }

/** Quick rewrites can share a file timestamp, which reads as unchanged; each database gets its own. */
let lastWritten = 0;

/** Writes a conversation database with the given steps (status and metadata overridable). */
export function writeConversationDb(file: string, steps: FixtureStep[], { executor = EXECUTOR_BLOB, trajectory = TRAJECTORY_BLOB as string | null } = {}): void {
  const db = new Database(file);
  try {
    db.exec(SCHEMA);
    const insert = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details) VALUES (?, ?, ?, ?, ?)');
    for (const s of steps) {
      const blob = STEP_BLOBS[s.blob];
      const error = 'error' in blob ? Buffer.from(blob.error, 'hex') : null;
      insert.run(s.idx, blob.type, s.status ?? blob.status, s.metadata === undefined ? Buffer.from(blob.metadata, 'hex') : s.metadata, error);
    }
    db.prepare('INSERT INTO executor_metadata VALUES (0, ?)').run(Buffer.from(executor, 'hex'));
    if (trajectory) db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(trajectory, 'hex'));
  } finally { db.close(); }
  lastWritten = Math.max(Date.now(), lastWritten + 1);
  utimesSync(file, new Date(lastWritten), new Date(lastWritten));
}

/** The fixture conversation: a turn with a response, three tool calls (one failed, one unknown), a canceled response, a response named only by code, and a compaction. */
export const CONVERSATION_STEPS: FixtureStep[] = [
  { idx: 1, blob: 'userInput' }, { idx: 2, blob: 'planner' }, { idx: 3, blob: 'toolDone' }, { idx: 4, blob: 'toolError' },
  { idx: 5, blob: 'toolInvalid' }, { idx: 6, blob: 'canceled' }, { idx: 7, blob: 'planner2' }, { idx: 8, blob: 'checkpoint' },
];

/** Transcript lines agy wrote for the fixture conversation (DONE steps only; step 7's model is the enum placeholder). */
export const TRANSCRIPT_LINES = [
  { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-25T19:27:30Z' },
  { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-25T19:27:37Z', model: 'gemini-4-neon-high',
    input_tokens: 4697, cache_read_tokens: 97932, output_tokens: 592, thinking: 'Looked at the files.' },
  { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-25T19:27:55Z', model: 'MODEL_PLACEHOLDER_M532',
    input_tokens: 5418, cache_read_tokens: 102630, output_tokens: 692 },
  { step_index: 8, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: '2026-11-25T20:01:06Z', input_tokens: 2518, cache_read_tokens: 440290, output_tokens: 3753 },
];
