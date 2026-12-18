import { formatByteSize } from "../../render";
import {
  getArrayProperty,
  getBooleanProperty,
  getNumberProperty,
  getStringProperty,
} from "../properties";

export function formatGlobOutput(result: object): string {
  const totalMatches = getNumberProperty(result, "totalMatches");
  const matches = getArrayProperty(result, "matches")?.length;
  const truncated = getBooleanProperty(result, "truncated");

  if (totalMatches === undefined || matches === undefined) {
    return "";
  }
  return `${matches} of ${totalMatches} matches${truncated ? " (truncated)" : ""}`;
}

export function formatGrepOutput(result: object): string {
  const path = getStringProperty(result, "path");
  const matches = getArrayProperty(result, "matches")?.length;
  const filesSearched = getNumberProperty(result, "filesSearched");
  const truncated = getBooleanProperty(result, "truncated");

  if (matches === undefined) {
    return path ?? "";
  }

  const location = path ? `${path}: ` : "";
  const files = filesSearched === undefined ? "" : ` in ${filesSearched} files`;

  return `${location}${matches} matches${files}${truncated ? " (truncated)" : ""}`;
}

export function formatListOutput(result: object): string {
  const path = getStringProperty(result, "path");
  const totalEntries = getNumberProperty(result, "totalEntries");
  const entries = getArrayProperty(result, "entries")?.length;
  const truncated = getBooleanProperty(result, "truncated");

  if (!path || totalEntries === undefined || entries === undefined) {
    return path ?? "";
  }

  return `${path}: ${entries} of ${totalEntries} entries${truncated ? " (truncated)" : ""}`;
}

export function formatReadOutput(result: object): string {
  const path = getStringProperty(result, "path");
  const startLine = getNumberProperty(result, "startLine");
  const endLine = getNumberProperty(result, "endLine");
  const totalLines = getNumberProperty(result, "totalLines");
  const header =
    path && startLine !== undefined && endLine !== undefined && totalLines !== undefined
      ? `${path}:${startLine}-${endLine} of ${totalLines}`
      : path;

  return header ?? "";
}

export function formatViewImageOutput(result: object): string {
  const mimeType = getStringProperty(result, "mimeType");
  const width = getNumberProperty(result, "width");
  const height = getNumberProperty(result, "height");
  const byteSize = getNumberProperty(result, "byteSize");
  const format = mimeType?.startsWith("image/")
    ? mimeType.slice("image/".length).toUpperCase()
    : mimeType;
  const dimensions = width !== undefined && height !== undefined ? `${width}×${height}` : undefined;

  return [format, dimensions, byteSize === undefined ? undefined : formatByteSize(byteSize)]
    .filter((detail): detail is string => detail !== undefined)
    .join(" · ");
}
