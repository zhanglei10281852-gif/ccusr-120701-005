// Diode-less keybed scanning.
//
// The controller drives one row at a time and waits for the columns to
// settle.  Three corners of a rectangle can show a fourth in another row;
// a mid-scan wiring change can present two separate scans as one chord.
// Confirmed keys and already-sent note-ons are never retracted.  Releases
// that may still be real are tracked; unaffected keys join the ensemble
// immediately.  A guessed contact never drives accompaniment.

export const midiNotes = {
  1: [60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 77, 79],   // wire revision 1
  2: [65, 64, 62, 60, 72, 71, 69, 67, 79, 77, 76, 74]    // revision 2: rows mirrored
};

const keyOf = (row, col) => `${row}:${col}`;
export function noteFor(revision, row, col) {
  return midiNotes[revision]?.[row * 4 + col] ?? null;
}

/**
 * Fold a stream of real reads into confirmed/tentative key state.
 * `reads` are {revision, at, row, columns, boot}, in arrival order.
 * Only stable drives are reads; the caller never fabricates one.
 */
export function foldScans(reads) {
  const confirmed = new Map();   // key -> {row,col,first_at,last_at,revision}
  const tentative = new Map();   // key -> {row,col,seen_at,reason}
  const sentOn = new Map();      // key -> {note,at,revision}
  const released = new Map();    // key -> {at,revision,condition}
  const events = [];
  const ambiguities = [];
  const wiringChanges = [];
  let revision = reads[0]?.revision ?? null;

  for (const read of reads) {
    if (read.revision !== revision) {
      wiringChanges.push({at: read.at, from: revision, to: read.revision,
        note: 'scans on the two wire revisions are not merged into one chord'});
      for (const [key, v] of tentative)
        ambiguities.push({kind: 'wiring-change', key, candidate: v,
          action: 'tentative dropped; any already-sent note-on is kept'});
      tentative.clear();
      revision = read.revision;
    }
    const cols = [...read.columns].sort((a, b) => a - b);
    const set = new Set(cols);

    for (const col of cols) {
      const key = keyOf(read.row, col);
      // Ghost possibility: this column is also present in another row that
      // shares *some* other column with row r (three corners of a rectangle).
      const ghostBy = [];
      for (const c0 of cols) {
        if (c0 === col) continue;
        for (const [k, v] of confirmed) {
          if (v.row !== read.row && v.col === c0 && confirmed.has(keyOf(v.row, col)))
            ghostBy.push({key: k, other_col: c0});
        }
      }
      const suspect = ghostBy.length > 0;
      if (confirmed.has(key)) {
        confirmed.get(key).last_at = read.at;   // stays, already sent
        continue;
      }
      if (suspect) {
        if (!tentative.has(key)) {
          tentative.set(key, {row: read.row, col, seen_at: read.at,
            reason: 'possible rectangle ghost'});
          ambiguities.push({kind: 'rectangle', key, at: read.at,
            crossed_with: ghostBy, action: 'tentative: does not drive accompaniment'});
        } else tentative.get(key).seen_at = read.at;
        continue;
      }
      // Electrically direct contact with no rectangle crossing: confirmed.
      confirmed.set(key, {row: read.row, col, first_at: read.at, last_at: read.at,
        revision: read.revision});
      events.push({kind: 'confirm', key, at: read.at, revision: read.revision});
      const note = noteFor(read.revision, read.row, col);
      if (note !== null && !sentOn.has(key)) {
        sentOn.set(key, {note, at: read.at, revision: read.revision});
        events.push({kind: 'note-on', key, note, at: read.at, revision: read.revision});
      }
    }

    // A tentative key that is absent on a clean re-read of its own row was
    // a ghost; it never sounded, so there is nothing to release.
    for (const [key, v] of tentative) {
      if (v.row === read.row && revision === v.revision && !set.has(v.col)) {
        ambiguities.push({kind: 'resolved-ghost', key, at: read.at,
          message: 'absent on a clean re-read; never sounded'});
        tentative.delete(key);
      }
    }

    // Releases: only for the row actually re-read, on the same wire revision.
    // Every other row's keys keep their confirmed state.
    for (const [key, v] of confirmed) {
      if (v.row !== read.row || v.revision !== read.revision) continue;
      if (!set.has(v.col)) {
        confirmed.delete(key);
        released.set(key, {at: read.at, revision: read.revision,
          condition: 'clean-row-read'});
        events.push({kind: 'release', key, note: noteFor(read.revision, v.row, v.col),
          at: read.at, revision: read.revision});
      }
    }
  }
  return {
    confirmed: [...confirmed].map(([key, v]) => ({key, ...v})),
    released: [...released].map(([key, v]) => ({key, ...v})),
    tentative: [...tentative].map(([key, v]) => ({key, ...v})),
    sent_note_ons: [...sentOn].map(([key, v]) => ({key, ...v})),
    events, ambiguities, wiringChanges,
    judgement: {
      rule: 'confirm direct stable reads; possible ghosts stay tentative; sent note-ons never retracted',
      needs_human_for_ambiguities: ambiguities.length,
      sounds_driven_by_guess: false
    }
  };
}

/** Common scan clock: a local 16-bit read tick, unwrapped in arrival order. */
export function scanTicks(reads, modulus = 65536) {
  const out = [];
  let last = null;
  for (const r of reads) {
    let v = r.at;
    if (last === null) last = v;
    else {
      const base = Math.floor(last / modulus) * modulus;
      let cand = base + v;
      if (cand - last > modulus / 2) cand -= modulus;
      else if (last - cand > modulus / 2) cand += modulus;
      last = cand;
    }
    out.push({...r, unwrapped: last});
  }
  return out;
}

/**
 * Explain, for the teacher, which keys passed confirmation and which beats
 * the room really heard.  No guessed key drives the accompaniment.
 */
export function explainJudgement({fold, beatGrid}) {
  const heardBeats = beatGrid.filter(b => b.output_played);
  return {
    confirmed_keys: fold.confirmed.map(v => ({
      key: v.key, note: noteFor(v.revision, v.row, v.col)})),
    tentative_keys: fold.tentative.map(v => ({key: v.key, reason: v.reason})),
    sent_ons_kept: fold.sent_note_ons.map(v => ({key: v.key, note: v.note, at: v.at})),
    beats_with_proven_sound: heardBeats.map(b => b.beat),
    beats_planned_only: beatGrid.filter(b => !b.output_played).map(b => b.beat),
    guess_drives_accompaniment: false,
    note: 'teacher sees both confirmed keys and the beats the room really heard'
  };
}
