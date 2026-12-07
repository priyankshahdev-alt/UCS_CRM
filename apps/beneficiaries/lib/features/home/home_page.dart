import 'dart:async';
import 'package:flutter/cupertino.dart' show CupertinoActivityIndicator;
import 'package:flutter/material.dart';
import 'package:flutter_tabler_icons/flutter_tabler_icons.dart';
import '../../core/lucide_icons.dart';
import '../../core/theme/app_colors.dart';
import '../../core/theme/app_theme.dart';
import '../../core/theme/modal_animation.dart';
import '../../core/utils/photo_utils.dart';
import '../../services/api_service.dart';
import '../../services/fingerprint_service.dart';
import '../../services/local_registration_store.dart';
import '../beneficiaries/add_beneficiary_sheet.dart';
import '../beneficiaries/edit_beneficiary_page.dart';
import '../beneficiaries/operator_sheet.dart';
import '../beneficiaries/pending_sync_page.dart';
import '../beneficiaries/sync_dialog.dart';
import '../profile/profile_page.dart';
import 'widgets/kits_page.dart';
import 'package:shared_preferences/shared_preferences.dart';

class HomePage extends StatefulWidget {
  final VoidCallback onLogout;
  const HomePage({super.key, required this.onLogout});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  Map<String, dynamic>? _volunteerData;
  StreamSubscription<Map<String, dynamic>>? _deviceEventSub;
  int? _registeredToday;
  int? _kitGivenToday;
  int _pendingCount = 0;
  List<Map<String, dynamic>> _todayList = const [];
  RefreshIndicatorStatus? _refreshStatus;

  final ScrollController _homeScroll = ScrollController();

  @override
  void initState() {
    super.initState();
    FingerprintService.initialize();
    _loadData();
    _checkDevice();
    _deviceEventSub = FingerprintService.onEvent.listen((event) {
      if (event['type'] == 'device_connected') _checkDevice();
    });
  }

  @override
  void dispose() {
    _deviceEventSub?.cancel();
    _homeScroll.dispose();
    FingerprintService.dispose();
    super.dispose();
  }

  Future<void> _loadData() async {
    _volunteerData = await ApiService.getVolunteerData();
    final pending = await LocalRegistrationStore.pendingCount();
    if (mounted) {
      setState(() => _pendingCount = pending);
    }
    await _loadTodayList();
    try {
      final data = await ApiService.get('/operator/kits');
      if (!mounted) return;
      setState(() {
        _registeredToday =
            (data['total_registered_today'] as num?)?.toInt() ?? 0;
        _kitGivenToday = (data['kit_given_today'] as num?)?.toInt() ?? 0;
      });
    } catch (_) {}
  }

  /// The list shown under the operator card: this operator's registrations
  /// created today (the server already scopes this to the worker).
  Future<void> _loadTodayList() async {
    final now = DateTime.now();
    final today = '${now.year.toString().padLeft(4, '0')}-'
        '${now.month.toString().padLeft(2, '0')}-'
        '${now.day.toString().padLeft(2, '0')}';
    try {
      final result = await ApiService.get(
        '/beneficiaries',
        queryParams: {
          'page': '1',
          'pageSize': '8',
          'date_from': today,
          'date_to': today,
        },
      );
      final rows = (result['data'] as List?) ?? const [];
      if (!mounted) return;
      setState(() {
        _todayList = rows
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
      });
    } catch (_) {
      // Keep the previous list; the rest of the home page still works.
    }
  }

  Future<bool> _checkDevice() async {
    try {
      return await FingerprintService.ensureConnected();
    } catch (_) {
      return false;
    }
  }

  bool get _canAdd => [
    'super_admin',
    'admin',
    'ngo',
    'accounts',
    'event_head',
    'worker',
  ].contains(_volunteerData?['role']);

  String get _name => (_volunteerData?['name'] ?? 'Volunteer').toString();

  // Registration -> bottom sheet (stays on Home, no route push).
  Future<void> _openRegistration() async {
    await showAddBeneficiarySheet(context);
    if (mounted) _loadData();
  }

  // Push everything saved on the phone to the server.
  Future<void> _openSync() async {
    await showSyncDialog(context);
    if (mounted) await _loadData();
  }

  /// Small sheet with the pending count and the "Sync Now" action. Shown when
  /// the pending-sync card is tapped.
  Future<void> _openSyncSheet() async {
    final pending = _pendingCount;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      barrierColor: const Color(0x66111827),
      sheetAnimationStyle: kSpringSheetStyle,
      builder: (ctx) => _SyncPromptSheet(
        pending: pending,
        onSync: () {
          Navigator.of(ctx).pop();
          _openSync();
        },
        onViewQueue: () {
          Navigator.of(ctx).pop();
          _openPending();
        },
      ),
    );
  }

  Future<void> _openPending() async {
    await Navigator.push(
      context,
      MaterialPageRoute(builder: (_) => const PendingSyncPage()),
    );
    if (mounted) await _loadData();
  }

  /// Opens the edit form in a modal sheet (not a page). Editing is the intent
  /// when a row is tapped, so there is no swipe-to-give flow here.
  Future<void> _openBeneficiary(Map<String, dynamic> member) async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      barrierColor: const Color(0x66111827),
      sheetAnimationStyle: kSpringSheetStyle,
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.94,
        child: Container(
          decoration: const BoxDecoration(
            color: AppTheme.background,
            borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 4),
                child: Column(
                  children: [
                    Container(
                      width: 38,
                      height: 4,
                      decoration: BoxDecoration(
                        color: AppColors.border,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Row(
                      children: const [
                        Expanded(
                          child: Text(
                            'Edit Beneficiary',
                            style: TextStyle(
                              fontSize: 17,
                              fontWeight: FontWeight.w700,
                              color: AppColors.textPrimary,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              Expanded(
                child: Stack(
                  children: [
                    Positioned.fill(
                      child: EditBeneficiaryPage(
                        beneficiary: member,
                        embedded: true,
                      ),
                    ),
                    // Same soft fade as the home list, so rows dissolve under
                    // the header instead of looking cut off inside a container.
                    Positioned(
                      top: 0,
                      left: 0,
                      right: 0,
                      child: IgnorePointer(
                        child: Container(
                          height: 18,
                          decoration: BoxDecoration(
                            gradient: LinearGradient(
                              begin: Alignment.topCenter,
                              end: Alignment.bottomCenter,
                              colors: [
                                AppTheme.background,
                                AppTheme.background.withValues(alpha: 0),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
    if (mounted) await _loadData();
  }

  // Distribution -> Operator Details form -> fingerprint/kit screen
  String get _setupStamp {
    final now = DateTime.now();
    final day =
        '${now.year}-${now.month.toString().padLeft(2, '0')}-${now.day.toString().padLeft(2, '0')}';
    final who = (_volunteerData?['login_id'] ?? _volunteerData?['id'] ?? _name)
        .toString();
    return '$who|$day';
  }

  Future<void> _openDistribution() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    final stamp = _setupStamp;
    final setupDone = prefs.getString('operator_setup_stamp') == stamp;

    await showOperatorSheet(
      context,
      name: _name,
      setupStamp: stamp,
      setupDone: setupDone,
    );
    if (mounted) _loadData();
  }

  // Kits Given Today -> kit list
  void _openMyDistributions() {
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => Scaffold(
          appBar: AppBar(title: const Text('Distributions')),
          body: const SafeArea(
            child: SingleChildScrollView(
              padding: EdgeInsets.fromLTRB(24, 8, 24, 32),
              child: KitsPage(),
            ),
          ),
        ),
      ),
    );
  }

  // ---- UI ----

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppTheme.background,
      body: _homeTab(),
    );
  }

  /// Opens the profile (and logout) from the profile card.
  Future<void> _openProfile() async {
    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => Scaffold(
          backgroundColor: AppTheme.background,
          appBar: AppBar(title: const Text('Profile')),
          body: ProfilePage(
            bottomPadding: 32,
            onLogout: () {
              Navigator.of(context).popUntil((route) => route.isFirst);
              widget.onLogout();
            },
          ),
        ),
      ),
    );
  }

  Widget _homeTab() {
    return SafeArea(
      bottom: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 12, 20, 0),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _heroCard(),
            const SizedBox(height: 16),

            // Always visible: pending registrations (or the all-synced state).
            _SyncCard(
              pending: _pendingCount,
              onOpen: _openSyncSheet,
            ),
            const SizedBox(height: 16),

            _sectionLabel('Quick actions'),
            const SizedBox(height: 10),
            _actionsRow(),

            const SizedBox(height: 22),
            _registeredTodayHeader(),
            const SizedBox(height: 12),

            // Only this list scrolls; everything above stays fixed.
            Expanded(
              child: Builder(
                builder: (context) {
                  final refreshing =
                      _refreshStatus == RefreshIndicatorStatus.snap ||
                          _refreshStatus == RefreshIndicatorStatus.refresh;
                  return Stack(
                    children: [
                      // Apple-style pull space: a tinted strip that grows with
                      // the drag (or stays open while refreshing) and carries a
                      // Cupertino spinner.
                      Positioned.fill(
                        child: AnimatedBuilder(
                          animation: _homeScroll,
                          builder: (context, _) {
                            final pull = _homeScroll.hasClients
                                ? (-_homeScroll.offset).clamp(0.0, 150.0)
                                : 0.0;
                            final height = refreshing
                                ? (pull > 64 ? pull : 64.0)
                                : pull;
                            if (height <= 0) return const SizedBox.shrink();
                            final progress = (height / 80).clamp(0.0, 1.0);
                            return Align(
                              alignment: Alignment.topCenter,
                              child: ShaderMask(
                                blendMode: BlendMode.dstIn,
                                shaderCallback: (rect) => const LinearGradient(
                                  begin: Alignment.centerLeft,
                                  end: Alignment.centerRight,
                                  colors: [
                                    Colors.transparent,
                                    Colors.white,
                                    Colors.white,
                                    Colors.transparent,
                                  ],
                                  stops: [0.0, 0.08, 0.92, 1.0],
                                ).createShader(rect),
                                child: Container(
                                  height: height,
                                  width: double.infinity,
                                  alignment: Alignment.center,
                                  decoration: BoxDecoration(
                                    gradient: LinearGradient(
                                      begin: Alignment.topCenter,
                                      end: Alignment.bottomCenter,
                                      colors: [
                                        AppTheme.background,
                                        const Color(0xFFD6E4FF),
                                        const Color(0xFFE9F1FF),
                                        AppTheme.background,
                                      ],
                                      stops: const [0.0, 0.22, 0.7, 1.0],
                                    ),
                                  ),
                                  child: Opacity(
                                    opacity: progress,
                                    child: const CupertinoActivityIndicator(
                                      radius: 12,
                                      color: AppColors.primaryBlue,
                                    ),
                                  ),
                                ),
                              ),
                            );
                          },
                        ),
                      ),
                      // Keeps the space open while the data reloads.
                      Positioned.fill(
                        child: AnimatedPadding(
                          duration: const Duration(milliseconds: 240),
                          curve: Curves.easeOutCubic,
                          padding: EdgeInsets.only(top: refreshing ? 64 : 0),
                          child: RefreshIndicator.noSpinner(
                            onRefresh: () async {
                              await _loadData();
                              await _checkDevice();
                            },
                            onStatusChange: (status) {
                              if (!mounted) return;
                              setState(() => _refreshStatus = status);
                            },
                            child: _registeredTodayList(),
                          ),
                        ),
                      ),
                      // Soft fade so rows dissolve under the header while
                      // scrolling.
                      Positioned(
                        top: 0,
                        left: 0,
                        right: 0,
                        child: AnimatedBuilder(
                          animation: _homeScroll,
                          builder: (context, _) {
                            final show = _homeScroll.hasClients &&
                                _homeScroll.offset > 4;
                            return IgnorePointer(
                              child: AnimatedOpacity(
                                opacity: show ? 1 : 0,
                                duration: const Duration(milliseconds: 180),
                                child: Container(
                                  height: 20,
                                  decoration: BoxDecoration(
                                    gradient: LinearGradient(
                                      begin: Alignment.topCenter,
                                      end: Alignment.bottomCenter,
                                      colors: [
                                        AppTheme.background,
                                        AppTheme.background.withValues(
                                          alpha: 0,
                                        ),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                            );
                          },
                        ),
                      ),
                    ],
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _sectionLabel(String text) {
    return Text(
      text,
      style: const TextStyle(
        fontSize: 11.5,
        fontWeight: FontWeight.w700,
        letterSpacing: 0.6,
        color: AppColors.pageLabel,
      ),
    );
  }

  /// Profile card: avatar + name on top, today's numbers in two tiles below.
  /// Tapping the card opens the profile page (where logout lives).
  Widget _heroCard() {
    final registered =
        _registeredToday == null ? '–' : '${_registeredToday! + _pendingCount}';
    final kits = _kitGivenToday == null ? '–' : '$_kitGivenToday';

    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _openProfile,
      child: Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: AppColors.surface,
          borderRadius: BorderRadius.circular(20),
        ),
        child: Column(
          children: [
            Row(
              children: [
                Container(
                  width: 46,
                  height: 46,
                  alignment: Alignment.center,
                  decoration: const BoxDecoration(
                    color: AppColors.primaryBlueSoft,
                    shape: BoxShape.circle,
                  ),
                  child: Text(
                    _name.isEmpty ? '?' : _name[0].toUpperCase(),
                    style: const TextStyle(
                      fontSize: 18,
                      fontWeight: FontWeight.w800,
                      color: AppColors.primaryBlue,
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Text(
                    _name.toUpperCase(),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 17,
                      height: 1.25,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 0.2,
                      color: AppColors.textPrimary,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 14),
            Row(
              children: [
                Expanded(
                  child: _statTile(
                    LucideIcons.userCheck,
                    'Registered today',
                    registered,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: _statTile(
                    TablerIcons.package,
                    'Kits given',
                    kits,
                    onTap: _openMyDistributions,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _statTile(
    IconData icon,
    String label,
    String value, {
    VoidCallback? onTap,
  }) {
    final tile = Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
      decoration: BoxDecoration(
        color: AppColors.primaryBlueSoft,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Row(
        children: [
          Icon(icon, size: 15, color: AppColors.primaryBlue),
          const SizedBox(width: 6),
          Text(
            value,
            style: const TextStyle(
              fontSize: 18,
              fontWeight: FontWeight.w900,
              color: AppColors.addBeneficiaryText,
            ),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 10,
                fontWeight: FontWeight.w600,
                color: AppColors.textSecondary,
              ),
            ),
          ),
        ],
      ),
    );

    if (onTap == null) return tile;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: tile,
    );
  }

  Widget _actionsRow() {
    return Row(
      children: [
        Expanded(
          child: _ActionPill(
            icon: LucideIcons.package,
            label: 'Distribution',
            background: const Color(0xFFF1ECFF),
            foreground: const Color(0xFF6D4AE0),
            onTap: _openDistribution,
          ),
        ),
        if (_canAdd) ...[
          const SizedBox(width: 10),
          Expanded(
            child: _ActionPill(
              icon: LucideIcons.userPlus,
              label: 'Register',
              background: AppColors.primaryBlueSoft,
              foreground: AppColors.primaryBlue,
              onTap: _openRegistration,
            ),
          ),
        ],
      ],
    );
  }

  /// Header row with the live count. Stays fixed at the top of the list.
  Widget _registeredTodayHeader() {
    final count =
        _registeredToday == null ? null : _registeredToday! + _pendingCount;

    return Row(
      children: [
        const Expanded(
          child: Text(
            'Registered Today',
            style: TextStyle(
              fontSize: 17,
              fontWeight: FontWeight.w700,
              color: AppColors.textPrimary,
            ),
          ),
        ),
        if (count != null)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(
              color: AppColors.primaryBlueSoft,
              borderRadius: BorderRadius.circular(20),
            ),
            child: Text(
              '$count',
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
                color: AppColors.primaryBlue,
              ),
            ),
          ),
      ],
    );
  }

  /// The only scrollable part of the home tab.
  Widget _registeredTodayList() {
    return ListView(
      controller: _homeScroll,
      physics: const BouncingScrollPhysics(
        parent: AlwaysScrollableScrollPhysics(),
      ),
      padding: const EdgeInsets.only(bottom: 140),
      children: [
        if (_todayList.isEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 22),
            decoration: BoxDecoration(
              color: AppColors.surfaceSoft,
              borderRadius: BorderRadius.circular(18),
            ),
            child: Column(
              children: [
                Container(
                  width: 42,
                  height: 42,
                  decoration: const BoxDecoration(
                    color: AppColors.surface,
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(
                    LucideIcons.userCircle,
                    size: 20,
                    color: AppColors.textTertiary,
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  _pendingCount > 0
                      ? 'Sync karte hi aaj ki registrations yahan dikhengi.'
                      : 'Aaj abhi koi registration nahi hui.',
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    fontSize: 12.5,
                    color: AppColors.textSecondary,
                  ),
                ),
              ],
            ),
          )
        else
          ..._todayList.asMap().entries.map(
                (entry) => _StaggerIn(
                  index: entry.key,
                  child: _todayTile(entry.value),
                ),
              ),
      ],
    );
  }

  Widget _todayTile(Map<String, dynamic> member) {
    final rawName = member['full_name']?.toString().trim() ?? '';
    final name = rawName.isEmpty ? 'Name not filled' : rawName;
    final mobile = member['mobile']?.toString().trim() ?? '';
    final photo = member['photo']?.toString();

    final ImageProvider? avatar = isInlinePhoto(photo)
        ? MemoryImage(dataUrlBytes(photo!))
        : (photo != null && photo.trim().isNotEmpty)
            ? NetworkImage(resolveMediaUrl(photo))
            : null;

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(16),
        boxShadow: const [
          BoxShadow(
            color: Color(0x0A111827),
            blurRadius: 12,
            offset: Offset(0, 4),
            spreadRadius: -6,
          ),
        ],
      ),
      child: Material(
        color: Colors.transparent,
        borderRadius: BorderRadius.circular(16),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () => _openBeneficiary(member),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
            child: Row(
              children: [
                CircleAvatar(
                  radius: 20,
                  backgroundColor: AppColors.primaryBlueSoft,
                  backgroundImage: avatar,
                  child: avatar != null
                      ? null
                      : Text(
                          name[0].toUpperCase(),
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w700,
                            color: AppColors.primaryBlue,
                          ),
                        ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: AppColors.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 1),
                      Text(
                        mobile.isNotEmpty ? mobile : 'No mobile number',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 11.5,
                          color: AppColors.textSecondary,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 4),
                const Icon(
                  LucideIcons.chevronRight,
                  size: 16,
                  color: AppColors.textTertiary,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

}

/// Fades + slides a row in, delayed by its index for a staggered entrance.
class _StaggerIn extends StatefulWidget {
  final int index;
  final Widget child;

  const _StaggerIn({required this.index, required this.child});

  @override
  State<_StaggerIn> createState() => _StaggerInState();
}

class _StaggerInState extends State<_StaggerIn>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;
  late final Animation<double> _fade;
  late final Animation<Offset> _slide;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 380),
    );
    final curve = CurvedAnimation(
      parent: _controller,
      curve: Curves.easeOutCubic,
    );
    _fade = curve;
    _slide = Tween<Offset>(
      begin: const Offset(0, 0.18),
      end: Offset.zero,
    ).animate(curve);

    _timer = Timer(Duration(milliseconds: 45 * widget.index), () {
      if (mounted) _controller.forward();
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return FadeTransition(
      opacity: _fade,
      child: SlideTransition(position: _slide, child: widget.child),
    );
  }
}

class _ActionPill extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color background;
  final Color foreground;
  final VoidCallback onTap;

  const _ActionPill({
    required this.icon,
    required this.label,
    required this.background,
    required this.foreground,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: background,
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: Container(
          height: 65,
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Row(
            children: [
              Icon(icon, size: 18, color: foreground),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w700,
                    color: foreground,
                  ),
                ),
              ),
              Icon(
                LucideIcons.chevronRight,
                size: 14,
                color: foreground.withValues(alpha: 0.6),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Reminder card. Shows pending records (or the all-synced state) and opens
/// the sync sheet when tapped.
class _SyncCard extends StatelessWidget {
  final int pending;
  final VoidCallback onOpen;

  const _SyncCard({
    required this.pending,
    required this.onOpen,
  });

  @override
  Widget build(BuildContext context) {
    final hasPending = pending > 0;
    final bg = hasPending ? const Color(0xFFFFF7E6) : AppColors.successGreenSoft;
    final iconBg =
        hasPending ? const Color(0xFFFFEBC7) : const Color(0xFFE2F5ED);
    final iconColor =
        hasPending ? AppColors.warning : AppColors.successGreen;

    return Material(
      color: bg,
      borderRadius: BorderRadius.circular(18),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onOpen,
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: iconBg,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(
                  hasPending
                      ? LucideIcons.refreshCw
                      : Icons.cloud_done_rounded,
                  size: 19,
                  color: iconColor,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      hasPending ? 'Pending Sync · $pending' : 'All synced',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w700,
                        color: AppColors.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      hasPending
                          ? 'Registrations phone pe saved hain'
                          : 'Koi pending registration nahi hai',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 12,
                        color: AppColors.textSecondary,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              const Icon(
                LucideIcons.chevronRight,
                size: 16,
                color: AppColors.textTertiary,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Sheet opened from the sync card. Holds the "Sync Now" action (or the
/// all-synced state when there is nothing left to push).
class _SyncPromptSheet extends StatelessWidget {
  final int pending;
  final VoidCallback onSync;
  final VoidCallback onViewQueue;

  const _SyncPromptSheet({
    required this.pending,
    required this.onSync,
    required this.onViewQueue,
  });

  @override
  Widget build(BuildContext context) {
    final hasPending = pending > 0;
    return Material(
      color: Colors.white,
      borderRadius: const BorderRadius.vertical(top: Radius.circular(28)),
      clipBehavior: Clip.antiAlias,
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 10, 20, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Center(
                child: Container(
                  width: 38,
                  height: 4,
                  decoration: BoxDecoration(
                    color: AppColors.border,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              const SizedBox(height: 16),
              Row(
                children: [
                  Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(
                      color: hasPending
                          ? const Color(0xFFFFEBC7)
                          : const Color(0xFFE2F5ED),
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: Icon(
                      hasPending
                          ? LucideIcons.refreshCw
                          : Icons.cloud_done_rounded,
                      size: 21,
                      color: hasPending
                          ? AppColors.warning
                          : AppColors.successGreen,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          hasPending ? 'Pending Sync · $pending' : 'All synced',
                          style: const TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                            color: AppColors.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          hasPending
                              ? 'Registrations phone pe saved hain. Server pe bhejne ke liye sync karo.'
                              : 'Sab registrations server pe pahunch gayi hain.',
                          style: const TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            color: AppColors.textSecondary,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 18),
              if (hasPending) ...[
                SizedBox(
                  width: double.infinity,
                  child: ElevatedButton.icon(
                    onPressed: onSync,
                    icon: const Icon(LucideIcons.refreshCw, size: 17),
                    label: const Text('Sync Now'),
                  ),
                ),
                const SizedBox(height: 2),
                Center(
                  child: TextButton(
                    onPressed: onViewQueue,
                    child: const Text('View pending records'),
                  ),
                ),
              ] else
                SizedBox(
                  width: double.infinity,
                  child: ElevatedButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text('Done'),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
