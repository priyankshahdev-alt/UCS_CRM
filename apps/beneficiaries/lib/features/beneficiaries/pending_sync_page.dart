import 'package:flutter/material.dart';

import '../../core/lucide_icons.dart';
import '../../core/theme/app_colors.dart';
import '../../core/theme/app_theme.dart';
import '../../core/widgets/app_skeleton.dart';
import '../../core/widgets/app_snackbar.dart';
import '../../core/widgets/empty_state.dart';
import '../../services/local_registration_store.dart';
import 'sync_dialog.dart';

/// The queue of registrations saved on this phone that still have to reach
/// the server. Each row can be retried alone or deleted, and the whole batch
/// can be pushed from the app bar.
class PendingSyncPage extends StatefulWidget {
  const PendingSyncPage({super.key});

  @override
  State<PendingSyncPage> createState() => _PendingSyncPageState();
}

class _PendingSyncPageState extends State<PendingSyncPage> {
  List<PendingRegistration> _records = const [];
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    final records = await LocalRegistrationStore.listPending();
    if (!mounted) return;
    setState(() {
      _records = records;
      _loading = false;
    });
  }

  Future<void> _syncAll() async {
    if (_records.isEmpty) return;
    await showSyncDialog(context);
    if (mounted) await _load();
  }

  Future<void> _syncOne(PendingRegistration record) async {
    await showSyncDialog(context, onlyIds: [record.localId]);
    if (mounted) await _load();
  }

  Future<void> _delete(PendingRegistration record) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        title: const Text('Delete registration?'),
        content: Text(
          '${record.fullName.isEmpty ? 'This beneficiary' : record.fullName} '
          'phone se delete ho jayega. Server pe kuch nahi bheja jayega.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('Cancel'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text(
              'Delete',
              style: TextStyle(color: AppColors.error),
            ),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await LocalRegistrationStore.delete(record.localId);
    if (!mounted) return;
    showAppSnackbar(context, 'Registration deleted', warning: true);
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppTheme.background,
      appBar: AppBar(
        title: const Text('Pending Sync'),
        actions: [
          if (_records.isNotEmpty)
            TextButton.icon(
              onPressed: _syncAll,
              icon: const Icon(LucideIcons.refreshCw, size: 17),
              label: const Text('Sync All'),
            ),
          const SizedBox(width: 8),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: _body(),
      ),
    );
  }

  Widget _body() {
    if (_loading) {
      return const SkeletonList(rows: 5);
    }
    if (_records.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.all(24),
        children: const [
          SizedBox(height: 80),
          EmptyState(
            icon: LucideIcons.checkCircle,
            title: 'All synced',
            message: 'Phone pe koi pending registration nahi hai.',
            dashed: true,
          ),
        ],
      );
    }

    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
      itemCount: _records.length + 1,
      separatorBuilder: (_, _) => const SizedBox(height: 10),
      itemBuilder: (context, i) {
        if (i == 0) {
          return Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Text(
              '${_records.length} registration${_records.length == 1 ? '' : 's'} waiting',
              style: const TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: AppColors.textSecondary,
              ),
            ),
          );
        }
        return _card(_records[i - 1]);
      },
    );
  }

  Widget _card(PendingRegistration r) {
    final name = r.fullName.trim().isEmpty ? 'Name not filled' : r.fullName;
    final failed = r.status == 'failed' || r.status == 'syncing';
    final duplicate = r.status == 'duplicate';

    final (Color bg, Color fg, String label) = duplicate
        ? (
            AppColors.primaryBlueSoft,
            AppColors.primaryBlue,
            'Duplicate',
          )
        : failed
            ? (
                const Color(0xFFFFF7E6),
                AppColors.warning,
                'Failed',
              )
            : (
                AppColors.surfaceSoft,
                AppColors.textSecondary,
                'Pending',
              );

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: AppTheme.radiusCard,
        boxShadow: AppTheme.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w700,
                        color: AppColors.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      [
                        if (r.mobile.isNotEmpty) r.mobile,
                        _formatCreated(r.createdAt),
                      ].join(' · '),
                      style: const TextStyle(
                        fontSize: 12.5,
                        color: AppColors.textSecondary,
                      ),
                    ),
                  ],
                ),
              ),
              Container(
                padding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                decoration: BoxDecoration(
                  color: bg,
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Text(
                  label,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w700,
                    color: fg,
                  ),
                ),
              ),
            ],
          ),
          if ((r.lastError ?? '').isNotEmpty) ...[
            const SizedBox(height: 10),
            Text(
              r.lastError!,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 12,
                height: 1.4,
                color: AppColors.error,
              ),
            ),
          ],
          const SizedBox(height: 12),
          const Divider(height: 1),
          const SizedBox(height: 8),
          Row(
            children: [
              TextButton.icon(
                onPressed: duplicate ? null : () => _syncOne(r),
                icon: const Icon(LucideIcons.refreshCw, size: 16),
                label: const Text('Retry'),
              ),
              const Spacer(),
              TextButton.icon(
                onPressed: () => _delete(r),
                style: TextButton.styleFrom(foregroundColor: AppColors.error),
                icon: const Icon(LucideIcons.xCircle, size: 16),
                label: const Text('Delete'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  String _formatCreated(String iso) {
    final date = DateTime.tryParse(iso)?.toLocal();
    if (date == null) return '';
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final day = DateTime(date.year, date.month, date.day);
    final time =
        '${date.hour.toString().padLeft(2, '0')}:${date.minute.toString().padLeft(2, '0')}';
    if (day == today) return 'Today $time';
    return '${date.day.toString().padLeft(2, '0')}/'
        '${date.month.toString().padLeft(2, '0')} $time';
  }
}
