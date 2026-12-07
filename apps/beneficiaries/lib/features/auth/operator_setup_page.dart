import '../../core/lucide_icons.dart';
import 'dart:convert';
import 'package:dropdown_button2/dropdown_button2.dart';
import 'package:flutter/material.dart';
import '../../core/theme/app_colors.dart';
import '../../core/theme/app_theme.dart';
import '../../core/widgets/app_skeleton.dart';
import '../../core/widgets/app_snackbar.dart';
import '../../services/api_service.dart';
import '../../core/utils/photo_utils.dart';
import 'package:image_picker/image_picker.dart';

class OperatorSetupPage extends StatefulWidget {
  final VoidCallback onComplete;

  final bool canGoBack;

  /// True when hosted inside a bottom sheet: no AppBar, the sheet header
  /// provides the close button.
  final bool embedded;

  const OperatorSetupPage({
    super.key,
    required this.onComplete,
    this.canGoBack = false,
    this.embedded = false,
  });

  @override
  State<OperatorSetupPage> createState() => _OperatorSetupPageState();
}

class _OperatorSetupPageState extends State<OperatorSetupPage> {
  bool _loading = true;
  bool _saving = false;
  String? _error;

  List<Map<String, dynamic>> _kits = [];

  // Kept only so an existing assignment's location stays on the record. The
  // setup form no longer shows state/city pickers.
  String? _selectedState;
  String? _selectedCity;
  final TextEditingController _eventController = TextEditingController();
  int? _selectedKitId;
  String? _selfieBase64;
  String? _selfieUrl;

  @override
  void initState() {
    super.initState();
    _loadDashboard();
  }

  @override
  void dispose() {
    _eventController.dispose();
    super.dispose();
  }

  Future<void> _loadDashboard() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final body = await ApiService.get('/operator/dashboard');
      if (!mounted) return;
      setState(() {
        _kits = ((body['kits'] as List?) ?? [])
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _selectedState = body['state']?.toString();
        _selectedCity = body['city']?.toString();
        final event = body['event'] as Map<String, dynamic>?;
        final savedEvent = event?['title']?.toString() ?? '';
        if (savedEvent.isNotEmpty) _eventController.text = savedEvent;
        _selectedKitId = body['kit_id'] != null
            ? (body['kit_id'] as num).toInt()
            : null;
        _selfieUrl =
            body['selfie_url']?.toString() ?? body['selfie']?.toString();
        _selfieBase64 = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString().replaceFirst('Exception: ', '');
        _loading = false;
      });
    }
  }

  Future<void> _pickSelfie(ImageSource source) async {
    try {
      final picked = await ImagePicker().pickImage(
        source: source,
        preferredCameraDevice: CameraDevice.front, // selfie camera
        imageQuality: 75,
        maxWidth: 1080,
      );
      if (picked == null) return;
      final bytes = await picked.readAsBytes();
      if (!mounted) return;
      setState(() {
        _selfieBase64 = base64Encode(bytes);
        _selfieUrl = null;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = 'Could not get the photo. Try again.');
    }
  }

  Future<void> _save() async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      String? selfieUrl = _selfieUrl;
      if (_selfieBase64 != null) {
        final up = await ApiService.post(
          '/operator/selfie',
          body: {'selfie_base64': _selfieBase64, 'mime_type': 'image/jpeg'},
        );
        selfieUrl = up['selfie_url']?.toString();
      }
      await ApiService.post(
        '/operator/self-assign',
        body: {
          // State/city are no longer asked for here; keep whatever the
          // operator already had on their assignment.
          'state': _selectedState,
          'city': _selectedCity,
          'event_name': _eventController.text.trim(),
          'kit_id': _selectedKitId,
          'selfie_url': selfieUrl,
        },
      );
      if (!mounted) return;
      widget.onComplete();
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    // Same flat field style as the registration sheet.
    final cleanTheme = Theme.of(context).copyWith(
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: const Color(0xFFF5F6F8),
        contentPadding:
            const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
        labelStyle: const TextStyle(
          fontSize: 13,
          color: AppColors.textSecondary,
        ),
        floatingLabelStyle: const TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w600,
          color: AppColors.primaryBlue,
        ),
        hintStyle: const TextStyle(
          fontSize: 13,
          color: AppColors.textTertiary,
        ),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: BorderSide.none,
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: BorderSide.none,
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: BorderSide.none,
        ),
        errorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: const BorderSide(color: AppColors.error, width: 1.2),
        ),
        focusedErrorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: const BorderSide(color: AppColors.error, width: 1.4),
        ),
      ),
    );
    final content = Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Flexible(
          child: ListView(
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 8),
            children: [
              if (_error != null) ...[
                        errorHint(context, _error!),
                        const SizedBox(height: 16),
                      ],
                      const SizedBox(height: 4),
                      TextFormField(
                        controller: _eventController,
                        decoration: const InputDecoration(
                          labelText: 'Event',
                          hintText: 'e.g. Diwali Camp',
                          prefixIcon: Icon(LucideIcons.calendar, size: 18),
                        ),
                        textInputAction: TextInputAction.next,
                      ),
                      const SizedBox(height: 14),
                      DropdownButtonFormField2<int>(
                        valueListenable:
                            ValueNotifier<int?>(_selectedKitId),
                        decoration: const InputDecoration(
                          labelText: 'Kit',
                          prefixIcon: Icon(LucideIcons.package, size: 18),
                        ),
                        hint: const Text('Select kit'),
                        items: _kits
                            .map(
                              (k) => DropdownItem<int>(
                                value: k['id'] != null
                                    ? (k['id'] as num).toInt()
                                    : null,
                                child: Text(
                                  k['name']?.toString() ?? 'Kit',
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            )
                            .toList(),
                        isExpanded: true,
                        onChanged: _loading
                            ? null
                            : (v) => setState(() => _selectedKitId = v),
                        iconStyleData: const IconStyleData(
                          iconSize: 18,
                          icon: Icon(
                            LucideIcons.chevronDown,
                            size: 18,
                            color: AppColors.textSecondary,
                          ),
                        ),
                        dropdownStyleData: const DropdownStyleData(
                          maxHeight: 280,
                          decoration: BoxDecoration(
                            borderRadius:
                                BorderRadius.all(Radius.circular(12)),
                          ),
                        ),
                        menuItemStyleData: const MenuItemStyleData(
                          padding: EdgeInsets.symmetric(horizontal: 12),
                        ),
                      ),
                      const SizedBox(height: 20),
                      Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: AppTheme.surface,
                          borderRadius: BorderRadius.circular(18),
                          boxShadow: AppTheme.cardShadow,
                        ),
                        child: Row(
                          children: [
                            if (_selfieBase64 != null)
                              ClipRRect(
                                borderRadius: BorderRadius.circular(14),
                                child: Image.memory(
                                  base64Decode(_selfieBase64!),
                                  width: 56,
                                  height: 56,
                                  fit: BoxFit.cover,
                                  errorBuilder: (_, _, _) =>
                                      _selfiePlaceholder(),
                                ),
                              )
                            else if (_selfieUrl != null &&
                                _selfieUrl!.isNotEmpty)
                              ClipRRect(
                                borderRadius: BorderRadius.circular(14),
                                child: Image.network(
                                  resolveMediaUrl(_selfieUrl),
                                  width: 56,
                                  height: 56,
                                  fit: BoxFit.cover,
                                  errorBuilder: (_, _, _) =>
                                      _selfiePlaceholder(),
                                ),
                              )
                            else
                              _selfiePlaceholder(),
                            const SizedBox(width: 12),
                            const Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    'Selfie',
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      fontWeight: FontWeight.w700,
                                      color: AppTheme.textPrimary,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(width: 8),
                            TextButton.icon(
                              onPressed: _saving
                                  ? null
                                  : () => _pickSelfie(ImageSource.camera),
                              style: TextButton.styleFrom(
                                minimumSize: const Size(0, 44),
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                ),
                                backgroundColor: AppColors.primaryBlueSoft,
                                foregroundColor: AppColors.addBeneficiaryText,
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(12),
                                ),
                              ),
                              icon: const Icon(LucideIcons.camera, size: 18),
                              label: Text(
                                (_selfieBase64 != null ||
                                        (_selfieUrl?.isNotEmpty ?? false))
                                    ? 'Change'
                                    : 'Add',
                                style: const TextStyle(
                                  fontSize: 13.5,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
            ],
          ),
        ),
        _saveBar(),
            ],
          );

    if (widget.embedded) {
      return Theme(
        data: cleanTheme,
        child: PopScope(canPop: widget.canGoBack, child: content),
      );
    }

    return Theme(
      data: cleanTheme,
      child: PopScope(
        canPop: widget.canGoBack,
        child: Scaffold(
          appBar: widget.canGoBack
              ? AppBar(
                  leading: IconButton(
                    icon: const Icon(LucideIcons.arrowLeft),
                    onPressed: () => Navigator.maybePop(context),
                  ),
                )
              : null,
          body: SafeArea(child: SizedBox.expand(child: content)),
        ),
      ),
    );
  }

  /// Sticky footer: the save button stays visible while the form scrolls.
  Widget _saveBar() {
    return Container(
      padding: const EdgeInsets.fromLTRB(20, 10, 20, 10),
      child: SafeArea(
        top: false,
        child: SizedBox(
          width: double.infinity,
          child: ElevatedButton.icon(
            onPressed: _saving ? null : _save,
            style: ElevatedButton.styleFrom(
              backgroundColor: AppColors.primaryBlueSoft,
              foregroundColor: AppColors.addBeneficiaryText,
              disabledBackgroundColor:
                  AppColors.primaryBlueSoft.withValues(alpha: 0.5),
              disabledForegroundColor:
                  AppColors.addBeneficiaryText.withValues(alpha: 0.5),
            ),
            icon: _saving
                ? const SkeletonBox(
                    width: 18,
                    height: 18,
                    borderRadius: 6,
                    baseColor: Color(0x262563EB),
                    shineColor: AppColors.primaryBlue,
                  )
                : const Icon(LucideIcons.arrowRight, size: 18),
            label: Text(_saving ? 'Saving...' : 'Save & Continue'),
          ),
        ),
      ),
    );
  }

  Widget _selfiePlaceholder() {
    return Container(
      width: 56,
      height: 56,
      decoration: BoxDecoration(
        color: AppTheme.surfaceSoft,
        borderRadius: BorderRadius.circular(16),
      ),
      child: const Icon(
        LucideIcons.user,
        color: AppTheme.textSecondary,
        size: 26,
      ),
    );
  }
}
