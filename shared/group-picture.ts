export function groupPictureRoom(group: { id: string; hosted?: { roomId: string } }) {
  return group.hosted?.roomId ?? `local-${group.id}`;
}
