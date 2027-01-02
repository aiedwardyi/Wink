// Deadlines stay in epoch milliseconds while elapsed time starts at process or page load.
export const steadyNow = () => Math.floor(performance.timeOrigin + performance.now());
