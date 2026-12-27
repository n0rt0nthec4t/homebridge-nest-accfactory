// Generated from src/utils.js by scripts/build.js. Do not edit directly.
export function parseDurationToSeconds(inputDuration, { defaultValue = null, min = 0, max = Infinity } = {}) {
  let normalisedSeconds = defaultValue;

  if (inputDuration !== undefined && inputDuration !== null) {
    inputDuration = String(inputDuration).trim().toLowerCase();

    // All unit groups are optional, so an empty string would otherwise match as zero.
    if (inputDuration === '' || inputDuration.startsWith('-') === true) {
      return defaultValue;
    }

    // Case: plain numeric seconds (e.g. "30")
    if (/^\d+$/.test(inputDuration) === true) {
      normalisedSeconds = Number(inputDuration);
    } else {
      // Normalise all known unit types to single characters
      inputDuration = inputDuration
        .replace(/(?<=\d)\s*(weeks?|w)(?=\D|$)/gi, 'w')
        .replace(/(?<=\d)\s*(days?|d)(?=\D|$)/gi, 'd')
        .replace(/(?<=\d)\s*(hours?|hrs?|hr|h)(?=\D|$)/gi, 'h')
        .replace(/(?<=\d)\s*(minutes?|mins?|min|m)(?=\D|$)/gi, 'm')
        .replace(/(?<=\d)\s*(seconds?|secs?|sec|s)(?=\D|$)/gi, 's')
        .replace(/ +/g, '');

      // Match format like "1w3d2h15m30s"
      let match = inputDuration.match(/^((\d+)w)?((\d+)d)?((\d+)h)?((\d+)m)?((\d+)s)?$/);

      if (Array.isArray(match) === true) {
        let total =
          Number(match[2] || 0) * 604800 + // weeks
          Number(match[4] || 0) * 86400 + // days
          Number(match[6] || 0) * 3600 + // hours
          Number(match[8] || 0) * 60 + // minutes
          Number(match[10] || 0); // seconds

        normalisedSeconds = total;
      }
    }

    // Fallback to default if parsing failed
    if (normalisedSeconds === null || Number.isFinite(normalisedSeconds) !== true) {
      normalisedSeconds = defaultValue;
    }

    // Apply optional bounds checking
    if (Number.isFinite(normalisedSeconds) === true) {
      if (Number.isFinite(min) === true && normalisedSeconds < min) {
        normalisedSeconds = min;
      }

      if (Number.isFinite(max) === true && normalisedSeconds > max) {
        normalisedSeconds = max;
      }
    }
  }

  return normalisedSeconds;
}
