// Per-movie cache folders. A content key looks like "q1:<hex>"; ":" is not allowed in Windows folder names.
const path = require('path');

function cacheDirFor(base, contentKey) {
    return path.join(base, String(contentKey).replace(/[^A-Za-z0-9_-]/g, '-'));
}

module.exports = { cacheDirFor };
