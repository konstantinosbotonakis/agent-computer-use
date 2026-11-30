// Loaded with `node --import` so that a process on macOS or Linux takes the branches it takes on
// Windows. It changes only what the process reports. A pipe name such as \\.\pipe\name is still a
// socket file there, in the working directory, so the process has to be started in a folder of its own.
Object.defineProperty(process, "platform", { value: "win32" });
