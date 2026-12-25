// The picked files of a message that waits for the link: kept in memory and in IndexedDB, so a reload or a restart
// still has them, and uploaded once the PC is back.
import { dropUpload, forgetUpload, onUploadJobs, queueUpload, uploadJobs } from "./big-upload";
import { measurePicture, rememberFile } from "./chat-image";
import { sendPicture, uploadedFile } from "./chip-upload";
import { chipFiles } from "./drafts";
import { boxFiles, composeMessage, type Attachment, type UploadAttachment } from "./composer-attachments";
import { roomFile } from "./room-drafts";
import { signInStands } from "./sign-in-stamp";
import { dropWaitingPicture, keepWaitingPicture, waitingPicture } from "./tray-media";

const files = new Map<string, File>();
const uploading = new Set<string>();
let opened: Promise<IDBDatabase> | undefined;

const isUpload = (chip: Attachment): chip is UploadAttachment => chip.kind === "upload";
export const needsUpload = (chips?: readonly Attachment[]): boolean => Boolean(chips?.some(isUpload));

/** What a composer line passes along of its files. When some have not reached the PC, its own copy learns the final text and chips. */
export function filesOf(line: { requestText: string; attachments: Attachment[] }) {
  const attached = boxFiles(line.attachments);
  if (!needsUpload(line.attachments)) return { attached };
  return {
    attached,
    attachments: line.attachments,
    onUploaded: (text: string, chips: Attachment[]) => {
      line.requestText = text;
      line.attachments = chips;
    },
  };
}

function ended<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function disk<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  opened ??= (() => {
    const request = indexedDB.open("wink-waiting-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    return ended(request);
  })();
  return ended(run((await opened).transaction("files", mode).objectStore("files")));
}

function hold(chip: UploadAttachment, file: File) {
  files.set(chip.id, file);
  if (chip.picture !== "image") return;
  keepWaitingPicture(chip.id, file);
  rememberFile(waitingPicture(chip.id), file);
}

/** Takes the files over from the composer's uploads. Without room on disk they last as long as the page. */
export async function keepWaitingFiles(chips: readonly Attachment[]): Promise<void> {
  const taken = chips.filter(isUpload).flatMap((chip) => {
    const file = uploadJobs().get(chip.id)?.file ?? roomFile(chip.id);
    if (!(file instanceof File)) return [];
    hold(chip, file);
    return [{ id: chip.id, file }];
  });
  if (signInStands()) await Promise.all(taken.map(({ id, file }) => disk("readwrite", (store) => store.put(file, id)))).catch(() => {});
}

/** Brings back the files of a message the last page left waiting. */
export async function loadWaitingFiles(chips: readonly Attachment[]): Promise<void> {
  await Promise.all(chips.filter(isUpload).map(async (chip) => {
    if (files.has(chip.id)) return;
    const file: unknown = await disk("readonly", (store) => store.get(chip.id)).catch(() => undefined);
    if (!(file instanceof File)) return;
    if (chip.picture === "image") await measurePicture(file);
    hold(chip, file);
  }));
}

/** The files loadWaitingFiles has here, in the order of their chips. */
export const waitingFiles = (chips: readonly Attachment[]): File[] => chips.flatMap((chip) => files.get(chip.id) ?? []);

/** `keepUploads`: the chips go back to the composer, which shows and retries them. */
export function dropWaitingFiles(chips: readonly Attachment[], keepUploads = false): void {
  for (const { id } of chips) {
    files.delete(id);
    dropWaitingPicture(id);
    if (!keepUploads && uploadJobs().has(id)) dropUpload(id);
    // the page may never have read it back
    void disk("readwrite", (store) => store.delete(id)).catch(() => {});
  }
}

/** The chips are in the box again: each uploads from its kept file, as one just picked does. */
async function returnWaitingFiles(chips: readonly Attachment[]): Promise<void> {
  if (!needsUpload(chips)) return;
  await loadWaitingFiles(chips);
  for (const chip of chips.filter(isUpload)) {
    const file = files.get(chip.id);
    if (file && !uploadJobs().has(chip.id)) queueUpload(chip.id, file, chip.uploadId, undefined, chip.shrink, sendPicture(file, chip));
  }
  dropWaitingFiles(chips, true);
}

chipFiles.toBox = (chips) => void returnWaitingFiles(chips);
chipFiles.drop = (chips) => dropWaitingFiles(chips);

/** The line as it draws while it waits: a file the PC does not have yet shows by its name, a picture from memory. */
export function waitingText(text: string, chips: readonly Attachment[]): string {
  return composeMessage(text, chips.map((chip) => {
    if (!isUpload(chip)) return chip;
    const shown = { id: chip.id, name: chip.name, size: chip.size };
    return waitingPicture(chip.id)
      ? { ...shown, kind: "image" as const, path: chip.id, mime: chip.type }
      : { ...shown, kind: "file" as const, path: chip.name, type: chip.type };
  }));
}

/** Stops whole-file uploads on a cut link; each goes again from the start. */
export function cutWaitingUploads(): void {
  for (const id of uploading) if (uploadJobs().get(id)?.send) dropUpload(id);
}

async function upload(chip: UploadAttachment): Promise<{ chip: Attachment; failed?: "unreachable" | "refused" }> {
  const before = uploadJobs().get(chip.id);
  // a whole-file send from before the link dropped may never answer
  if (!before || before.phase === "failed" || (before.send && before.phase !== "done")) {
    const file = files.get(chip.id);
    if (!file) return { chip, failed: "refused" };
    if (before) dropUpload(chip.id);
    queueUpload(chip.id, file, chip.uploadId, undefined, chip.shrink, sendPicture(file, chip));
  }
  uploading.add(chip.id);
  const job = await new Promise<ReturnType<ReturnType<typeof uploadJobs>["get"]>>((resolve) => {
    const look = () => {
      const now = uploadJobs().get(chip.id);
      if (now && now.phase !== "done" && now.phase !== "failed") return;
      stop();
      resolve(now);
    };
    const stop = onUploadJobs(look);
    look();
  });
  uploading.delete(chip.id);
  if (job?.phase === "done" && job.result) {
    forgetUpload(chip.id);
    return { chip: uploadedFile(chip.id, job.result, job.uploadId, chip.picture) };
  }
  return { chip, failed: !job || job.unreachable ? "unreachable" : "refused" };
}

/** Uploads what is still missing. Chips that made it stay done, so the next try sends only the rest. */
export async function uploadWaitingFiles(chips: readonly Attachment[]): Promise<{ chips: Attachment[]; failed?: "unreachable" | "refused" }> {
  const results = await Promise.all(chips.map((chip) => (isUpload(chip) ? upload(chip) : { chip, failed: undefined })));
  const failed = results.some((result) => result.failed === "refused") ? "refused" : results.find((result) => result.failed)?.failed;
  return { chips: results.map((result) => result.chip), failed };
}
