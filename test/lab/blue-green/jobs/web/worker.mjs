// Works until it is told to stop; the lab counts from Docker's events how many of it ran at once.
const working = setInterval(() => console.log("working"), 5_000);
process.on("SIGTERM", () => clearInterval(working));
