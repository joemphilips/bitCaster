import { LogLevel, type ILogger } from "@microsoft/signalr";

const ACCESS_TOKEN_VALUE = /([?&]access_token=)[^&#\s]*/gi;

/**
 * Writes SignalR client logs to the console as the default SignalR logger does, but without the value of an
 * `access_token` query parameter. The order hub sends its NIP-98 token in the WebSocket URL, and the SignalR
 * WebSocket transport logs that URL.
 */
export const hubLogger: ILogger = {
  log(level: LogLevel, message: string) {
    if (level < LogLevel.Information) return;
    const text = `[${new Date().toISOString()}] ${LogLevel[level]}: ${message.replace(ACCESS_TOKEN_VALUE, "$1Redacted")}`;
    if (level >= LogLevel.Error) console.error(text);
    else if (level === LogLevel.Warning) console.warn(text);
    else console.info(text);
  },
};
