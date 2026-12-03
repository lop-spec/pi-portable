import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Internal Freehand adapter; share the existing topic writer, not Pi's hooks,
// tool registry, transcript or memory directory configuration.
try {
  const agentDir = process.argv[2];
  if (!agentDir || !path.isAbsolute(agentDir)) throw new Error('Missing local rule profile');
  const source = fs.realpathSync(path.join(agentDir, 'extensions/lop-memory-inject.ts'));
  const { commitSharedMemory } = await import(pathToFileURL(source).href);
  const { final, firstMessage, lastMessage, id } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const result = await commitSharedMemory({ final, firstMessage, lastMessage, id, agentDir });
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stdout.write(JSON.stringify({ result: 'writer-unavailable', write: 'none' }));
  process.exitCode = 1;
}
