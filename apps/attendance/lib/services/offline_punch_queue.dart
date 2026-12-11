import 'package:sqflite/sqflite.dart';
import 'package:path/path.dart';

/// Stores punch-in/out records locally in SQLite when the device is offline.
/// Each record is queued and synced to the backend when connectivity returns.
class OfflinePunchQueue {
  static Database? _db;

  // v2 added `worker_id`: a queue is shared by every account that uses the
  // device, so without it one worker's pending punch was replayed with the
  // next worker's token and landed on the wrong person's attendance.
  // v3 adds `in_flight` so the foreground app and the background worker can
  // never replay the same punch at the same time.
  static const int _version = 3;

  static Future<Database> get _database async {
    if (_db != null) return _db!;
    final dbPath = await getDatabasesPath();
    _db = await openDatabase(
      join(dbPath, 'offline_punches.db'),
      version: _version,
      onCreate: (db, version) async {
        await db.execute('''
          CREATE TABLE pending_punches (
            local_id TEXT PRIMARY KEY,
            action TEXT NOT NULL,
            code TEXT,
            latitude REAL,
            longitude REAL,
            punch_method TEXT,
            timestamp TEXT NOT NULL,
            worker_id TEXT,
            synced INTEGER NOT NULL DEFAULT 0,
            in_flight INTEGER NOT NULL DEFAULT 0,
            in_flight_at TEXT
          )
        ''');
      },
      onUpgrade: (db, oldVersion, newVersion) async {
        if (oldVersion < 2) {
          await db.execute(
            'ALTER TABLE pending_punches ADD COLUMN worker_id TEXT',
          );
        }
        if (oldVersion < 3) {
          await db.execute(
            'ALTER TABLE pending_punches ADD COLUMN in_flight INTEGER NOT NULL DEFAULT 0',
          );
          await db.execute(
            'ALTER TABLE pending_punches ADD COLUMN in_flight_at TEXT',
          );
        }
      },
    );
    return _db!;
  }

  static Map<String, dynamic> _toMap(Map<String, Object?> row) {
    return {
      'local_id': row['local_id'],
      'action': row['action'],
      'code': row['code'],
      'latitude': row['latitude'],
      'longitude': row['longitude'],
      'punch_method': row['punch_method'],
      'timestamp': row['timestamp'],
      'worker_id': row['worker_id'],
    };
  }

  /// Add a punch record to the queue.
  static Future<void> enqueue(Map<String, dynamic> record) async {
    final db = await _database;
    await db.insert('pending_punches', {
      'local_id': record['local_id'],
      'action': record['action'],
      'code': record['code'],
      'latitude': record['latitude'],
      'longitude': record['longitude'],
      'punch_method': record['punch_method'],
      'timestamp': record['timestamp'],
      'worker_id': record['worker_id'],
      'synced': 0,
    }, conflictAlgorithm: ConflictAlgorithm.replace);
  }

  /// Get pending (unsynced) records for [workerId].
  ///
  /// Rows queued before v2 carry no owner; they are still returned so an
  /// in-flight punch from another account is never silently thrown away.
  static Future<List<Map<String, dynamic>>> getPending({
    String? workerId,
  }) async {
    final db = await _database;
    final rows = await db.query(
      'pending_punches',
      where: workerId == null || workerId.isEmpty
          ? 'synced = ?'
          : 'synced = ? AND (worker_id IS NULL OR worker_id = ?)',
      whereArgs: workerId == null || workerId.isEmpty ? [0] : [0, workerId],
      orderBy: 'timestamp ASC',
    );
    return rows.map(_toMap).toList();
  }

  /// Atomically claims the pending punches for one worker.
  ///
  /// The foreground app and WorkManager run in different isolates, so an
  /// in-memory `_syncing` flag cannot stop them both replaying the same row.
  /// The transaction below marks the selected rows as `in_flight`, and a row
  /// left behind by a crashed sync is reclaimed after [staleAfter].
  static Future<List<Map<String, dynamic>>> claimPending({
    String? workerId,
    Duration staleAfter = const Duration(minutes: 10),
  }) async {
    final db = await _database;
    final now = DateTime.now().toUtc();
    final staleBefore = now.subtract(staleAfter).toIso8601String();
    return db.transaction((txn) async {
      await txn.update(
        'pending_punches',
        {'in_flight': 0, 'in_flight_at': null},
        where:
            'synced = 0 AND in_flight = 1 AND (in_flight_at IS NULL OR in_flight_at < ?)',
        whereArgs: [staleBefore],
      );

      final where = workerId == null || workerId.isEmpty
          ? 'synced = 0 AND in_flight = 0'
          : 'synced = 0 AND in_flight = 0 AND (worker_id IS NULL OR worker_id = ?)';
      final whereArgs = workerId == null || workerId.isEmpty
          ? <Object?>[]
          : <Object?>[workerId];

      final rows = await txn.query(
        'pending_punches',
        where: where,
        whereArgs: whereArgs,
        orderBy: 'timestamp ASC',
      );
      if (rows.isEmpty) return <Map<String, dynamic>>[];

      final ids = rows.map((r) => r['local_id'] as String).toList();
      final placeholders = List.filled(ids.length, '?').join(',');
      await txn.update(
        'pending_punches',
        {'in_flight': 1, 'in_flight_at': now.toIso8601String()},
        where: 'local_id IN ($placeholders)',
        whereArgs: ids,
      );
      return rows.map(_toMap).toList();
    });
  }

  /// Releases a claimed row after a transient failure so it is retried later.
  static Future<void> release(String localId) async {
    final db = await _database;
    await db.update(
      'pending_punches',
      {'in_flight': 0, 'in_flight_at': null},
      where: 'local_id = ?',
      whereArgs: [localId],
    );
  }

  /// Number of pending records.
  static Future<int> pendingCount({String? workerId}) async {
    final db = await _database;
    final result = await db.rawQuery(
      workerId == null || workerId.isEmpty
          ? 'SELECT COUNT(*) as count FROM pending_punches WHERE synced = 0'
          : 'SELECT COUNT(*) as count FROM pending_punches '
                'WHERE synced = 0 AND (worker_id IS NULL OR worker_id = ?)',
      workerId == null || workerId.isEmpty ? null : [workerId],
    );
    return (result.first['count'] as int?) ?? 0;
  }

  /// Remove a synced record by its local id.
  static Future<void> remove(String localId) async {
    final db = await _database;
    await db.delete(
      'pending_punches',
      where: 'local_id = ?',
      whereArgs: [localId],
    );
  }

  /// Clear all pending records (after successful sync).
  static Future<void> clear() async {
    final db = await _database;
    await db.delete('pending_punches');
  }

  /// Close the database (call on app shutdown).
  static Future<void> close() async {
    if (_db != null) {
      await _db!.close();
      _db = null;
    }
  }
}
