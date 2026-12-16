import { getStringProperty } from "../properties";

/**
 * Returns the complete joined stdout/stderr text. Bounding and truncation are
 * applied at the compact-rendering boundary in `format.ts`.
 */
export function formatShellOutput(result: object): string {
  const stdout = getStringProperty(result, "stdout");
  const stderr = getStringProperty(result, "stderr");
  const backgroundJobId = getStringProperty(result, "backgroundJobId");
  const output = joinOutputStreams(stdout, stderr).trimEnd();
  if (!backgroundJobId) {
    return output;
  }
  const notice = `Moved to background Job ${backgroundJobId}.`;
  return output ? `${output}\n${notice}` : notice;
}

function joinOutputStreams(stdout: string | undefined, stderr: string | undefined): string {
  if (!stdout) {
    return stderr ?? "";
  }

  if (!stderr) {
    return stdout;
  }

  return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
}
