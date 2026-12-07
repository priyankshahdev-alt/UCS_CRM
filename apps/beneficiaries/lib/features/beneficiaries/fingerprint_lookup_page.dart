import '../../core/lucide_icons.dart';
import 'dart:async';
import 'package:flutter/material.dart';
import '../../core/theme/app_colors.dart';
import '../../core/theme/modal_animation.dart';
import '../../core/widgets/app_snackbar.dart';
import '../../services/api_service.dart';
import '../../services/fingerprint_service.dart';
import '../auth/operator_setup_page.dart';
import 'beneficiary_detail_page.dart';
import 'beneficiary_search_page.dart';
import 'photo_verification_page.dart';

class FingerprintLookupPage extends StatefulWidget {
  final String name;
  final bool canAdd;

  /// True when hosted inside a bottom sheet: no AppBar, the sheet header
  /// provides the close button.
  final bool embedded;

  const FingerprintLookupPage({
    super.key,
    this.name = 'Volunteer',
    this.canAdd = true,
    this.embedded = false,
  });

  @override
  State<FingerprintLookupPage> createState() => _FingerprintLookupPageState();
}

class _FingerprintLookupPageState extends State<FingerprintLookupPage> {
  bool _loading = false;
  bool _navigating = false;
  String? _error;

  bool? _deviceConnected;
  StreamSubscription<Map<String, dynamic>>? _deviceEventSub;

  List<Map<String, dynamic>>? _templateCache;
  Map<String, dynamic>? _matchedBeneficiary;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _checkDevice());
    _deviceEventSub = FingerprintService.onEvent.listen(_handleDeviceEvent);
  }

  @override
  void dispose() {
    _deviceEventSub?.cancel();
    FingerprintService.stopCapture();
    super.dispose();
  }

  Future<void> _handleDeviceEvent(Map<String, dynamic> event) async {
    final type = event['type'];
    if (type == 'device_connected') {
      await _checkDevice();
      if (mounted && _deviceConnected == true) {
        setState(() => _error = null);
      }
    } else if (type == 'device_disconnected') {
      await FingerprintService.stopCapture();
      // Android briefly re-enumerates the USB bus on plug/unplug (and when
      // other apps touch the device), firing a spurious DETACHED. Do not mark
      // the device lost until a re-probe says it's truly gone.
      await Future<void>.delayed(const Duration(milliseconds: 400));
      if (!mounted) return;
      await _checkDevice();
    }
  }

  Future<void> _checkDevice() async {
    var connected = false;
    try {
      connected = await FingerprintService.ensureConnected();
    } catch (_) {
      connected = false;
    }
    if (!mounted) return;
    setState(() {
      _deviceConnected = connected;
      if (connected) _error = null;
    });
  }

  Future<void> _findBeneficiary() async {
    if (_loading || _navigating) return;
    if (_deviceConnected != true) {
      await _checkDevice();
      if (_deviceConnected != true) {
        if (mounted) {
          showAppSnackbar(
            context,
            'Scanner is not connected. Please connect the fingerprint device.',
            error: true,
          );
        }
        return;
      }
    }
    setState(() {
      _loading = true;
      _error = null;
      _matchedBeneficiary = null;
    });
    showAppSnackbar(context, 'Scanning fingerprint…');

    try {
      await _findBeneficiaryRaw();
     } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _navigating = false;
        _error = e.toString().replaceFirst('Exception: ', '');
        _matchedBeneficiary = null;
      });
    }
  }

  Future<void> _cancelScanning() async {
    await FingerprintService.stopCapture();
    if (!mounted) return;
    setState(() {
      _loading = false;
      _navigating = false;
      _error = null;
      _matchedBeneficiary = null;
    });
  }

  /// Opens the operator details form in a sheet so the operator can update
  /// their event, kit or selfie without leaving the distribution flow.
  Future<void> _openOperatorSetup() async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      sheetAnimationStyle: kSpringSheetStyle,
      builder: (ctx) => FractionallySizedBox(
        heightFactor: 0.86,
        child: Container(
          decoration: const BoxDecoration(
            color: AppColors.background,
            borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 6),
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
                            'Operator details',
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
                child: OperatorSetupPage(
                  canGoBack: true,
                  embedded: true,
                  onComplete: () => Navigator.of(ctx).pop(),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _findBeneficiaryRaw() async {
    // capture() reconnects on its own (`ensureConnected`), so no pre-check is
    // needed here - a stale/transient connection self-heals before the scan.
    final result = await FingerprintService.capture(
      deviceType: BiometricDeviceType.secugenHamsterPro20,
    );
    if (!result.success) {
      throw Exception(result.error ?? 'Fingerprint capture failed');
    }
    if (result.template.isEmpty) {
      throw Exception('No fingerprint template extracted from the scan');
    }

    final candidates = await _loadTemplates();
    if (candidates.isEmpty) {
      throw Exception(
        'No raw-format fingerprints enrolled on the server yet. '
        'Enroll a beneficiary first (with the SecuGen scanner).',
      );
    }

    final identify = await FingerprintService.sourceafisIdentify(
      result.template,
      candidates.map((c) => c['template'].toString()).toList(),
    );
    final matches = (identify['matches'] as List?) ?? [];
    if (matches.isEmpty) {
      throw Exception('No beneficiary found with this fingerprint. Try again.');
    }

    matches.sort(
      (a, b) =>
          ((b as Map)['score'] as num).compareTo((a as Map)['score'] as num),
    );
    final best = Map<String, dynamic>.from(matches.first as Map);
    final bestIndex = (best['index'] as num).toInt();
    final beneficiaryId = candidates[bestIndex]['beneficiary_id']?.toString();
    if (beneficiaryId == null) {
      throw Exception('Matched record has no beneficiary id');
    }

    final response = await ApiService.get('/beneficiaries/$beneficiaryId');
    if (!mounted) return;
    final profile = Map<String, dynamic>.from(response);
    setState(() {
      _matchedBeneficiary = profile;
      _error = null;
      _navigating = true;
    });
    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => BeneficiaryDetailPage(beneficiary: profile),
      ),
    );
    if (!mounted) return;
    setState(() {
      _loading = false;
      _navigating = false;
      _matchedBeneficiary = null;
    });
  }

  /// Fallback when the fingerprint cannot be read: the operator searches for
  /// the beneficiary, captures a photo as proof of collection, and only then
  /// reaches the detail page where the kit swipe is available.
  Future<void> _openPhotoFallback() async {
    if (_loading) return;
    await FingerprintService.stopCapture();
    if (!mounted) return;

    final selected = await showModalBottomSheet<Map<String, dynamic>>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      sheetAnimationStyle: kSpringSheetStyle,
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.94,
        child: ClipRRect(
          borderRadius: const BorderRadius.vertical(top: Radius.circular(28)),
          child: const BeneficiarySearchPage(selectionMode: true),
        ),
      ),
    );
    if (selected == null || !mounted) return;

    final proof = await Navigator.push<Map<String, dynamic>>(
      context,
      MaterialPageRoute(
        builder: (_) => PhotoVerificationPage(beneficiary: selected),
      ),
    );
    final url = proof?['file_url']?.toString();
    if (url == null || url.isEmpty || !mounted) return;

    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => BeneficiaryDetailPage(
          beneficiary: selected,
          verificationMethod: 'photo_fallback',
          proofDocumentUrl: url,
        ),
      ),
    );
    if (!mounted) return;
    setState(() {
      _error = null;
      _matchedBeneficiary = null;
    });
  }

  Future<List<Map<String, dynamic>>> _loadTemplates({
    bool force = false,
  }) async {
    final cache = _templateCache;
    final cacheValid = cache != null && cache.isNotEmpty;
    if (cacheValid && !force) return cache;
    try {
      final response = await ApiService.get(
        '/biometrics/templates',
        timeout: const Duration(minutes: 2),
      );
      final list = response['templates'] as List? ?? [];
      final items = list.map((e) => Map<String, dynamic>.from(e)).toList();
      _templateCache = items;
      return items;
    } finally {
      if (mounted) setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    final matched = _matchedBeneficiary != null;
    final bool deviceGrey = _deviceConnected != true;
    final Color accent = _loading
        ? AppColors.successGreen
        : matched
        ? AppColors.successGreen
        : deviceGrey
        ? AppColors.disabled
        : _error == null
        ? AppColors.primaryBlue
        : AppColors.error;
    final Color accentSoft = _loading
        ? AppColors.successGreenSoft
        : matched
        ? AppColors.successGreenSoft
        : deviceGrey
        ? AppColors.surfaceSoft
        : _error == null
        ? AppColors.primaryBlueSoft
        : AppColors.errorSoft;

    final Color labelColor;
    final Color labelBg;
    if (deviceGrey) {
      labelColor = AppColors.textSecondary;
      labelBg = AppColors.surfaceSoft;
    } else if (_error != null) {
      labelColor = AppColors.error;
      labelBg = AppColors.errorSoft;
    } else {
      labelColor = AppColors.successGreen;
      labelBg = AppColors.successGreenSoft;
    }

    return Scaffold(
      appBar: widget.embedded
          ? null
          : AppBar(
              automaticallyImplyLeading: false,
            ),
      body: SafeArea(
        child: LayoutBuilder(
          builder: (context, constraints) {
            final centerY = constraints.maxHeight / 2;
            final String? stateLabel =
                (_error != null && _error != 'Device not connected')
                ? _error
                : null;
            return Stack(
              children: [
                Positioned(
                  top: 8,
                  right: 16,
                  child: Material(
                    color: AppColors.primaryBlueSoft,
                    borderRadius: BorderRadius.circular(20),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(20),
                      onTap: _loading ? null : _openOperatorSetup,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 7,
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: const [
                            Icon(
                              LucideIcons.user,
                              size: 15,
                              color: AppColors.primaryBlue,
                            ),
                            SizedBox(width: 6),
                            Text(
                              'Operator details',
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w700,
                                color: AppColors.primaryBlue,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                Align(
                  alignment: const Alignment(0, -0.28),
                  child: AnimatedSwitcher(
                    duration: const Duration(milliseconds: 300),
                    transitionBuilder: (child, animation) =>
                        FadeTransition(opacity: animation, child: child),
                    child: _loading
                        ? _ScanningFingerprintIndicator(
                            key: const ValueKey('scanning'),
                            accent: accent,
                            accentSoft: accentSoft,
                          )
                        : _IdleFingerprintGlyph(
                            key: ValueKey(
                              matched
                                  ? 'matched'
                                  : (_error == null ? 'idle' : 'error'),
                            ),
                            accent: accent,
                            accentSoft: accentSoft,
                            matched: matched,
                          ),
                  ),
                ),
                Positioned(
                  left: 40,
                  right: 40,
                  bottom: 92,
                  child: ElevatedButton.icon(
                    onPressed: _loading ? _cancelScanning : _findBeneficiary,
                    style: ElevatedButton.styleFrom(
                      minimumSize: const Size(0, 50),
                      backgroundColor: _loading
                          ? AppColors.errorSoft
                          : AppColors.primaryBlueSoft,
                      foregroundColor: _loading
                          ? AppColors.error
                          : AppColors.addBeneficiaryText,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(14),
                      ),
                    ),
                    icon: Icon(
                      _loading ? LucideIcons.x : LucideIcons.fingerprint,
                      size: 19,
                    ),
                    label: Text(_loading ? 'Cancel' : 'Scan'),
                  ),
                ),
                if (!_loading && stateLabel != null)
                  Positioned(
                    left: 32,
                    right: 32,
                    top: centerY + 120,
                    child: Align(
                      alignment: Alignment.topCenter,
                      child: AnimatedContainer(
                        duration: const Duration(milliseconds: 200),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 14,
                          vertical: 8,
                        ),
                        decoration: BoxDecoration(
                          color: labelBg,
                          borderRadius: BorderRadius.circular(14),
                        ),
                        child: Text(
                          stateLabel,
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w500,
                            color: labelColor,
                          ),
                        ),
                      ),
                    ),
                  ),
                if (!_loading)
                  Positioned(
                    left: 24,
                    right: 24,
                    bottom: 16,
                    child: TextButton.icon(
                      onPressed: _openPhotoFallback,
                      icon: const Icon(LucideIcons.camera, size: 18),
                      label: const Text('Manual Verification'),
                    ),
                  ),
              ],
            );
          },
        ),
      ),
    );
  }
}

/// Idle fingerprint icon with a subtle pulsing ring and material ripple
/// to communicate that it is tappable.
class _IdleFingerprintGlyph extends StatefulWidget {
  final Color accent;
  final Color accentSoft;
  final bool matched;

  const _IdleFingerprintGlyph({
    super.key,
    required this.accent,
    required this.accentSoft,
    required this.matched,
  });

  @override
  State<_IdleFingerprintGlyph> createState() => _IdleFingerprintGlyphState();
}

class _IdleFingerprintGlyphState extends State<_IdleFingerprintGlyph>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1800),
  )..repeat(reverse: true);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) {
        final t = _controller.value;
        return SizedBox(
          width: 280,
          height: 280,
          child: Stack(
            alignment: Alignment.center,
            children: [
              if (!widget.matched)
                for (var i = 0; i < 3; i++) _buildRing(t, i),
              Material(
                color: widget.accentSoft,
                shape: const CircleBorder(),
                clipBehavior: Clip.antiAlias,
                child: SizedBox(
                  width: 184,
                  height: 184,
                  child: Icon(
                    widget.matched
                        ? LucideIcons.checkCircle
                        : LucideIcons.fingerprint,
                    size: 88,
                    color: widget.accent,
                  ),
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  /// An expanding, fading ring that radiates outward from the icon to
  /// signal the operator to tap it.
  Widget _buildRing(double t, int i) {
    final p = (t + i / 3) % 1.0;
    final scale = 0.55 + 0.9 * p;
    final opacity = (1 - p).clamp(0.0, 1.0) * 0.55;
    return Transform.scale(
      scale: scale,
      child: Opacity(
        opacity: opacity,
        child: Container(
          width: 192,
          height: 192,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            border: Border.all(color: widget.accent, width: 2),
          ),
        ),
      ),
    );
  }
}

class _ScanningFingerprintIndicator extends StatefulWidget {
  final Color accent;
  final Color accentSoft;

  const _ScanningFingerprintIndicator({
    super.key,
    required this.accent,
    required this.accentSoft,
  });

  @override
  State<_ScanningFingerprintIndicator> createState() =>
      _ScanningFingerprintIndicatorState();
}

class _ScanningFingerprintIndicatorState
    extends State<_ScanningFingerprintIndicator>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1600),
  )..repeat();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) {
        return SizedBox(
          width: 280,
          height: 280,
          child: Stack(
            alignment: Alignment.center,
            children: [
              for (var i = 0; i < 3; i++)
                Transform.scale(
                  scale: 0.45 + 0.55 * ((_controller.value + i * 0.33) % 1.0),
                  child: Container(
                    width: 280,
                    height: 280,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: widget.accentSoft.withValues(alpha: 0.55),
                    ),
                  ),
                ),
              Container(
                width: 184,
                height: 184,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: widget.accentSoft,
                ),
                child: Icon(
                  LucideIcons.fingerprint,
                  size: 88,
                  color: widget.accent,
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
