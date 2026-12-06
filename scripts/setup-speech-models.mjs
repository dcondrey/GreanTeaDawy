// Downloads the optional speaker-analysis models into <DATA_DIR>/models (checksummed). Usage:
//   npm run speech:models                  diarization + script alignment
//   npm run speech:models -- --all         also vocal separation
//   npm run speech:models -- segmentation  specific models (segmentation, embedding, aligner, vocals)
import { loadConfig } from '../server/src/config.js';
import { SPEECH_MODELS, SPEECH_MODEL_IDS, SPEECH_FEATURES, installSpeechModel, speechModelStatus } from '../server/src/speech/models.js';

const args = process.argv.slice(2);
const wanted = args.includes('--all') ? SPEECH_MODEL_IDS : args.filter((a) => !a.startsWith('--'));
const ids = wanted.length ? wanted : [...SPEECH_FEATURES.diarize, ...SPEECH_FEATURES.align];
const bad = ids.filter((id) => !SPEECH_MODELS[id]);
if (bad.length) {
  console.error(`Unknown model${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}. Models: ${SPEECH_MODEL_IDS.join(', ')}`);
  process.exit(1);
}
const dir = `${loadConfig().dataDir}/models`;
for (const id of ids) {
  const m = SPEECH_MODELS[id];
  let shown = -1;
  process.stdout.write(`${id}: ${m.label} (${(m.bytes / 1e6).toFixed(0)} MB, ${m.license}) `);
  await installSpeechModel(dir, id, (p) => {
    const pct = Math.floor(p * 10);
    if (pct > shown) { shown = pct; process.stdout.write('.'); }
  });
  console.log(' ok');
}
console.table((await speechModelStatus(dir)).map(({ id, installed, license }) => ({ id, installed, license })));
