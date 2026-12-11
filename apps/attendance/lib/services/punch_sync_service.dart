import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:workmanager/workmanager.dart';

import 'api_exception.dart';
import 'api_service.dart';
import 'backend_switcher.dart';
import 'offline_punch_queue.dart';
import 'punch_sync_registrant_stub.dart'
    if (dart.library.io) 'punch_sync_registrant_io.dart';
import 'remote_config_service.dart';

/// Replays punches that were queued while the device was offline.
///
/// The same implementation runs from the UI and from a WorkManager background
/// isolate, so a punch queued while the app was closed is sent as soon as the
/// OS gives the background worker network access.
class PunchSyncService {
  PunchSyncService._();

  static const String oneOffTask = 'com.actitrack.acticos.punchsync.oneoff';
  static const String periodicTask = 'com.actitrack.acticos.punchsync';
  static const String _noticeKey = 'pending_punch_sync_notice';

  static bool _workmanagerReady = false;
  static bool _foregroundSyncing = false;

  /// Initializes WorkManager. Safe to call more than once.
  static Future<void> initializeBackgroundTasks() async {
    if (kIsWeb) return;
    if (defaultTargetPlatform != TargetPlatform.android &&
        defaultTargetPlatform != TargetPlatform.iOS) {
      return;
    }
    if (_workmanagerReady) return;
    try {
      await Workmanager().initialize(punchSyncCallbackDispatcher);
      _workmanagerReady = true;
    } catch (_) {}
  }

  /// Registers the 15-minute safety net. Android enforces a 15-minute minimum.
  static Future<void> schedulePeriodicSync() async {
    if (kIsWeb) return;
    if (defaultTargetPlatform != TargetPlatform.android &&
        defaultTargetPlatform != TargetPlatform.iOS) {
      return;
    }
    await initializeBackgroundTasks();
    if (!_workmanagerReady) return;
    try {
      await Workmanager().registerPeriodicTask(
        periodicTask,
        periodicTask,
        frequency: const Duration(minutes: 15),
        constraints: Constraints(networkType: NetworkType.connected),
        existingWorkPolicy: ExistingPeriodicWorkPolicy.keep,
        backoffPolicy: BackoffPolicy.linear,
        backoffPolicyDelay: const Duration(seconds: 30),
      );
    } catch (_) {}
  }

  /// Schedules a network-constrained one-off task. This is what makes an
  /// offline punch sync as soon as the phone gets internet again, instead of
  /// waiting for the next 15-minute periodic run.
  static Future<void> scheduleOneOffSync() async {
    if (kIsWeb) return;
    if (defaultTargetPlatform != TargetPlatform.android &&
        defaultTargetPlatform != TargetPlatform.iOS) {
      return;
    }
    await initializeBackgroundTasks();
    if (!_workmanagerReady) return;
    try {
      await Workmanager().registerOneOffTask(
        oneOffTask,
        oneOffTask,
        constraints: Constraints(networkType: NetworkType.connected),
        existingWorkPolicy: ExistingWorkPolicy.keep,
        backoffPolicy: BackoffPolicy.linear,
        backoffPolicyDelay: const Duration(seconds: 30),
      );
    } catch (_) {}
  }

  /// Runs from the WorkManager isolate.
  static Future<bool> runBackgroundTask(String task) async {
    try {
      WidgetsFlutterBinding.ensureInitialized();
      try {
        ensurePluginRegistrant();
      } catch (_) {}
      await BackendSwitcher.load();
      await RemoteConfigService.instance.init();
      final result = await syncPending(fromBackground: true);
      // false tells WorkManager the work should be retried (offline or a
      // transient server failure). Missing auth is not retryable until the
      // worker logs in again, so that finishes successfully.
      return !result.retryable;
    } catch (_) {
      return false;
    }
  }

  /// Replays every claimed punch for [workerId] (or the cached current worker).
  static Future<PunchSyncResult> syncPending({
    String? workerId,
    bool fromBackground = false,
  }) async {
    if (_foregroundSyncing) {
      return PunchSyncResult(
        pendingCount: await OfflinePunchQueue.pendingCount(),
        retryable: true,
      );
    }
    _foregroundSyncing = true;
    try {
      final pendingBefore = await OfflinePunchQueue.pendingCount();
      if (pendingBefore == 0) {
        return const PunchSyncResult();
      }

      final online = await ApiService.checkConnectivity();
      if (!online) {
        return PunchSyncResult(pendingCount: pendingBefore, retryable: true);
      }

      final sessionOk = await ApiService.ensureSession();
      if (!sessionOk) {
        return PunchSyncResult(pendingCount: pendingBefore, online: true);
      }
      final token = await ApiService.getToken();
      if (token == null || token.isEmpty) {
        return PunchSyncResult(pendingCount: pendingBefore, online: true);
      }

      var workerIdToUse = workerId?.trim() ?? '';
      if (workerIdToUse.isEmpty) {
        final worker = await ApiService.getWorkerData();
        workerIdToUse = worker?['id']?.toString() ?? '';
      }
      if (workerIdToUse.isEmpty) {
        return PunchSyncResult(pendingCount: pendingBefore, online: true);
      }

      final records = await OfflinePunchQueue.claimPending(
        workerId: workerIdToUse,
      );
      if (records.isEmpty) {
        return PunchSyncResult(pendingCount: pendingBefore, online: true);
      }

      var syncedCount = 0;
      String? rejectedMessage;
      var transientFailure = false;

      for (final record in records) {
        final localId = record['local_id']?.toString() ?? '';
        if (localId.isEmpty) continue;
        try {
          final punchTime = DateTime.tryParse(
            record['timestamp']?.toString() ?? '',
          );
          final lat = (record['latitude'] as num?)?.toDouble();
          final lng = (record['longitude'] as num?)?.toDouble();
          if (lat == null || lng == null) {
            // A corrupt row can never be replayed; drop it instead of wedging
            // every punch queued behind it.
            await OfflinePunchQueue.remove(localId);
            continue;
          }

          switch (record['action']?.toString()) {
            case 'punch_in':
              await ApiService.punchIn(
                record['code'] ?? '',
                lat,
                lng,
                punchMethod: record['punch_method'] as String?,
                punchTime: punchTime,
              );
              break;
            case 'punch_out':
              await ApiService.punchOut(
                lat,
                lng,
                punchMethod: record['punch_method'] as String?,
                punchTime: punchTime,
              );
              break;
            default:
              await OfflinePunchQueue.remove(localId);
              continue;
          }

          await OfflinePunchQueue.remove(localId);
          syncedCount++;
        } on ApiException catch (e) {
          if (e.kind != ApiErrorKind.business) {
            // Transient: leave the row queued and retry on the next pass.
            await OfflinePunchQueue.release(localId);
            transientFailure = true;
            break;
          }
          // The server rejected the punch outright. Retrying forever would
          // block the rows behind it, so drop it and surface the reason.
          await OfflinePunchQueue.remove(localId);
          rejectedMessage = e.message;
        } catch (_) {
          await OfflinePunchQueue.release(localId);
          transientFailure = true;
          break;
        }
      }

      if (rejectedMessage != null && fromBackground) {
        await _saveNotice(rejectedMessage);
      }

      final pendingAfter = await OfflinePunchQueue.pendingCount(
        workerId: workerIdToUse,
      );
      return PunchSyncResult(
        syncedCount: syncedCount,
        rejectedMessage: rejectedMessage,
        online: true,
        retryable: transientFailure || pendingAfter > 0,
        pendingCount: pendingAfter,
      );
    } finally {
      _foregroundSyncing = false;
    }
  }

  /// Returns and clears the last background rejection, so the UI can explain
  /// why a queued punch disappeared while the app was closed.
  static Future<String?> takeNotice() async {
    final prefs = await SharedPreferences.getInstance();
    final notice = prefs.getString(_noticeKey);
    if (notice != null) {
      await prefs.remove(_noticeKey);
    }
    return notice;
  }

  static Future<void> _saveNotice(String message) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_noticeKey, message);
  }
}

class PunchSyncResult {
  final int syncedCount;
  final String? rejectedMessage;
  final bool online;
  final bool retryable;
  final int pendingCount;

  const PunchSyncResult({
    this.syncedCount = 0,
    this.rejectedMessage,
    this.online = false,
    this.retryable = false,
    this.pendingCount = 0,
  });

  bool get syncedAny => syncedCount > 0;
}

/// WorkManager entry point. Must stay top-level and keep the `vm:entry-point`
/// annotation so Dart keeps it reachable when Android/iOS starts the app in the
/// background.
@pragma('vm:entry-point')
void punchSyncCallbackDispatcher() {
  Workmanager().executeTask((task, inputData) {
    return PunchSyncService.runBackgroundTask(task);
  });
}
