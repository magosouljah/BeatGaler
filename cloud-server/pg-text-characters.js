'use strict';

// PostgreSQL text rejects NUL, and malformed UTF-16 must not be converted to a replacement character.
function hasPgTextCharacters(value) {
  return !value.includes('\0') && value.isWellFormed();
}

module.exports = { hasPgTextCharacters };
