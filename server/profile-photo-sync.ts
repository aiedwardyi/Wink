import type { AppConfig } from "./config.ts";
import { stamp, writeSyncOperation, type ProfileSyncOperation, type ProfileSyncState } from "./profile-sync.ts";

type Profile = NonNullable<AppConfig["profile"]>;

/** Stamped after the photo it replaces, also when that one came from a PC whose clock runs ahead. */
export function recordPhotoChoice(profile: AppConfig["profile"], previous?: AppConfig["profile"], now = Date.now()): void {
  if (profile && "avatarUrl" in profile) profile.avatarSync = { recordedAt: Math.max(now, (previous?.avatarSync?.recordedAt ?? 0) + 1) };
}

export function publishProfilePhoto(
  folder: string,
  workspaceId: string,
  profile: AppConfig["profile"],
  assetFor: (profile: Profile, folder: string) => string | null | undefined,
  next: (input: Pick<ProfileSyncOperation, "entity" | "entityId" | "changes">, now: number) => ProfileSyncOperation,
): Profile["avatarSync"] {
  if (!profile || (!profile.avatarUrl && !profile.avatarCleared)) return;
  const previous = profile.avatarSync;
  if (previous?.workspaceId === workspaceId && previous.stamp) return;
  if (!previous && profile.avatarUrl && profile.avatarUrl === profile.googleAvatarUrl) return;
  const avatarAsset = profile.avatarUrl ? assetFor(profile, folder) : null;
  if (profile.avatarUrl && !avatarAsset) return;
  // A choice from before photo sync must not outrank a dated choice on another PC.
  const recordedAt = previous?.recordedAt ?? 1;
  const operation = next({ entity: "photo", entityId: "profile", changes: { avatarAsset, avatarCleared: !avatarAsset } }, recordedAt);
  writeSyncOperation(folder, operation);
  return { recordedAt, workspaceId, stamp: stamp(operation) };
}

export function importProfilePhoto(
  folder: string,
  workspaceId: string,
  profile: AppConfig["profile"],
  photo: ProfileSyncState["photo"],
  importAvatar: (folder: string, asset: string) => string | null,
  missingAssets: string[],
): Profile | undefined {
  if (!photo) return;
  const previous = profile?.avatarSync;
  const version = stamp(photo);
  if (previous?.workspaceId === workspaceId && previous.stamp && previous.stamp >= version) return;
  // A local choice made during the async log read has not been published yet.
  if (previous && !previous.stamp && previous.recordedAt >= photo.recordedAt) return;
  const avatarSync = { recordedAt: photo.recordedAt, workspaceId, stamp: version };
  const asset = photo.changes.avatarAsset;
  if (asset === null) return { avatarUrl: undefined, avatarCleared: true, avatarSync };
  const avatarUrl = importAvatar(folder, asset);
  if (!avatarUrl) {
    missingAssets.push(asset);
    return;
  }
  return { avatarUrl, avatarCleared: undefined, avatarSync };
}
