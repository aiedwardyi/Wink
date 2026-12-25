/** Whether a Date can hold this time; formatting any other one throws. */
export const isRealTime = (at: number) => Math.abs(at) <= 8.64e15;
