import { spawn } from 'node:child_process';
import path from 'node:path';
import { ChatGptPlanError } from './chatgpt-responses.mjs';

// Only the fixed script is on the command line. Credential data crosses stdin/stdout as bytes,
// never process arguments, files, or diagnostic messages.
export function protectWindowsSession(text, decrypt = false) {
  const operation = decrypt ? 'Unprotect' : 'Protect';
  const source = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$purpose = [Text.Encoding]::UTF8.GetBytes('BABOK Analyst ChatGPT plan session v1')
$result = [Security.Cryptography.ProtectedData]::${operation}($bytes, $purpose, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($result))`;
  const systemRoot = process.env.SystemRoot;
  const failure = () => new ChatGptPlanError('Windows could not protect or open the ChatGPT session for this user.', 503);
  return new Promise((resolve, reject) => {
    if (!systemRoot || !path.win32.isAbsolute(systemRoot)) return reject(failure());
    const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', source], {
      windowsHide: true, timeout: 15_000, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.setEncoding('ascii');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stdin.on('error', () => reject(failure()));
    child.on('error', () => reject(failure()));
    child.on('close', (code) => {
      if (code !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(output)) return reject(failure());
      resolve(decrypt ? Buffer.from(output, 'base64').toString('utf8') : output);
    });
    child.stdin.end(decrypt ? text : Buffer.from(text, 'utf8').toString('base64'));
  });
}
