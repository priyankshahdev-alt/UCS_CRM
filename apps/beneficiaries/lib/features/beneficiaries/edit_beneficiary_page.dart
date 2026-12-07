import 'dart:async';
import 'dart:convert';

import 'package:dropdown_button2/dropdown_button2.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:image/image.dart' as img;

import '../../core/lucide_icons.dart';
import '../../core/theme/app_colors.dart';
import '../../core/theme/app_theme.dart';
import '../../core/theme/modal_animation.dart';
import '../../core/widgets/app_skeleton.dart';
import '../../core/widgets/app_snackbar.dart';
import '../../core/utils/photo_utils.dart';
import '../../services/api_service.dart';
import 'camera_capture_page.dart';
import 'document_capture_page.dart';
import 'fingerprint_enroll_panel.dart';

String _compactJpeg(String base64) {
  try {
    final decoded = img.decodeImage(base64Decode(base64));
    if (decoded == null) return base64;
    final longest =
        decoded.width > decoded.height ? decoded.width : decoded.height;
    final scale = longest > 1600 ? 1600 / longest : 1.0;
    final resized = img.copyResize(
      decoded,
      width: (decoded.width * scale).round(),
      height: (decoded.height * scale).round(),
    );
    return base64Encode(img.encodeJpg(resized, quality: 85));
  } catch (_) {
    return base64;
  }
}

enum _DocType { aadhaar, udid, disability }

/// Completes an imported record. The form is the same shape as the registration
/// page, but every field the import left blank is empty and waiting: nothing is
/// required except the name, so the operator can save partial progress and add
/// documents, aadhaar and fingerprints in as many passes as it takes.
class EditBeneficiaryPage extends StatefulWidget {
  final Map<String, dynamic> beneficiary;

  /// True when hosted inside a bottom sheet: no AppBar, no identity card.
  final bool embedded;

  const EditBeneficiaryPage({
    super.key,
    required this.beneficiary,
    this.embedded = false,
  });

  @override
  State<EditBeneficiaryPage> createState() => _EditBeneficiaryPageState();
}

class _EditBeneficiaryPageState extends State<EditBeneficiaryPage> {
  final _formKey = GlobalKey<FormState>();
  final _fullNameController = TextEditingController();
  final _mobileController = TextEditingController();
  final _occupationController = TextEditingController();
  final _certNoController = TextEditingController();
  final _locationController = TextEditingController();
  final _cityController = TextEditingController();
  final _stateController = TextEditingController();
  final _pincodeController = TextEditingController();
  final _aadhaarController = TextEditingController();
  final _disabilityPctController = TextEditingController();
  final _dobController = TextEditingController();

  final List<Map<String, dynamic>> _ngos = [];
  String? _selectedNgoId;

  String? _gender;
  DateTime? _dob;
  String? _disabilityType;
  bool _loading = false;
  bool _loadingFiles = true;
  String? _loadFilesError;

  /// Data URL of the beneficiary photo, or null when the record has none.
  String? _photo;
  String? _photoBase64;
  // Documents already on the server, so an operator does not re-scan a copy
  // that is already filed.
  final Map<String, int> _existingDocCounts = {};

  /// Latest existing document per type, so a preview can be shown.
  final Map<String, Map<String, dynamic>> _existingDocLatest = {};
  final List<_PendingDoc> _docs = [
    _PendingDoc(type: _DocType.aadhaar, label: 'Aadhaar Card'),
    _PendingDoc(type: _DocType.udid, label: 'UDID Card / Disability'),
  ];

  // Finger positions already enrolled.
  final List<String> _enrolledFingers = [];

  /// Every enrolled fingerprint image (data URLs) for this record.
  final List<Map<String, dynamic>> _fingerprintImages = [];

  static const String _docAadhaar = 'aadhaar_card';
  static const String _docUdid = 'udid_card';
  static const String _docDisability = 'handicap_certificate';

  static const List<String> _disabilityTypes = [
    'Locomotor / Orthopedic',
    'Visual Impairment',
    'Hearing Impairment',
    'Speech & Language',
    'Intellectual Disability',
    'Mental Illness',
    'Multiple Disabilities',
    'Cerebral Palsy',
    'Autism Spectrum Disorder',
    'Dwarfism',
    'Leprosy Cured',
    'Other',
  ];

  static const List<String> _genders = [
    'Male',
    'Female',
    'Other',
    'Transgender',
  ];

  static const List<String> _beneficiaryTypes = [
    'Visually Impaired Individuals',
    'Persons with Disabilities (PwD)',
    'Specially Abled Individuals',
    'Underprivileged Children',
    'Underprivileged Women',
    'Senior Citizens',
    'Orphaned Children',
    'Slum-Dwelling Families',
    'Rural and Tribal Communities',
    'Widows and Single Mothers',
    'Homeless Individuals',
    'Needy Families',
    'Students from Low-Income Families',
    'Unemployed Youth',
    'Flood-Affected Families',
    'Daily Wage Workers',
  ];

  String? _beneficiaryType;

  /// Maps a stored value onto one of [options] case-insensitively. Imports
  /// write 'FEMALE'/'TRANSGENDER' while the app writes 'Female', so the raw
  /// value is matched to the option spelling. A value with no match (the
  /// disability type is free text from the sheet, e.g. 'Blindness') is kept as
  /// it is, and [_optionList] makes sure it is offered so the dropdown always
  /// has exactly one item matching its value.
  static String? _normalize(List<String> options, Object? raw) {
    final v = raw?.toString().trim() ?? '';
    if (v.isEmpty) return null;
    for (final o in options) {
      if (o.toLowerCase() == v.toLowerCase()) return o;
    }
    return v;
  }

  static List<String> _optionList(List<String> options, String? current) {
    final out = List<String>.of(options);
    final c = current?.trim() ?? '';
    if (c.isNotEmpty && !out.any((o) => o.toLowerCase() == c.toLowerCase())) {
      out.insert(0, c);
    }
    return out;
  }

  List<String> _genderItems() => _optionList(_genders, _gender);

  List<String> _disabilityItems() => _optionList(_disabilityTypes, _disabilityType);

  String get _code => widget.beneficiary['beneficiary_code']?.toString() ?? '';

  @override
  void initState() {
    super.initState();
    _applyRecord(widget.beneficiary);
    _loadNgos();
    _loadExistingFiles();
    _prefillArea();
    _loadFullRecord();
  }

  /// Fills the form from a beneficiary map. Used both with the (possibly
  /// partial) row passed in and with the full record fetched from the server.
  void _applyRecord(Map<String, dynamic> b) {
    void setText(TextEditingController c, Object? v) {
      final s = v?.toString();
      if (s != null && s.isNotEmpty) c.text = s;
    }

    setText(_fullNameController, b['full_name']);
    setText(_mobileController, b['mobile']);
    setText(_occupationController, b['occupation']);
    setText(_certNoController, b['certificate_number']);
    setText(_locationController, b['address_line_1']);
    setText(_cityController, b['city']);
    setText(_stateController, b['state']);
    setText(_pincodeController, b['pincode']);
    setText(_aadhaarController, b['aadhaar_number']);

    final photo = b['photo']?.toString();
    if (photo != null && photo.isNotEmpty) _photo = photo;

    _gender = _normalize(_genders, b['gender']) ?? _gender;
    _beneficiaryType =
        _normalize(_beneficiaryTypes, b['beneficiary_type']) ?? _beneficiaryType;

    final dob = _parseDob(b['date_of_birth']?.toString());
    if (dob != null) {
      _dob = dob;
      _dobController.text = _formatDob(dob);
    }

    final ngo = b['ngo_id']?.toString();
    if (ngo != null && ngo.isNotEmpty) _selectedNgoId = ngo;

    final list = b['disabilities'];
    if (list is List && list.isNotEmpty) {
      final d = list.first;
      if (d is Map) {
        _disabilityType =
            _normalize(_disabilityTypes, d['disability_type']) ??
                _disabilityType;
        final pct = d['disability_percentage'];
        if (pct != null && pct.toString().isNotEmpty) {
          _disabilityPctController.text = pct.toString();
        }
        final certNo = d['certificate_number']?.toString() ?? '';
        if (certNo.isNotEmpty) _certNoController.text = certNo;
      }
    }
  }

  /// The list row can be partial, so pull the full record to show every field
  /// that was filled during registration.
  Future<void> _loadFullRecord() async {
    final id = widget.beneficiary['id']?.toString() ?? '';
    if (id.isEmpty) return;
    try {
      final result = await ApiService.get('/beneficiaries/$id');
      final data = result['data'] is Map ? result['data'] : result;
      if (data is! Map || !mounted) return;
      setState(() => _applyRecord(Map<String, dynamic>.from(data)));
    } catch (_) {
      // Keep whatever the row already had.
    }
  }

  /// City/state come from the operator's own area (their Operator Details
  /// choice) whenever the record itself does not have them, so the operator
  /// only types them when the beneficiary is from somewhere else.
  Future<void> _prefillArea() async {
    if (_cityController.text.trim().isNotEmpty &&
        _stateController.text.trim().isNotEmpty) {
      return;
    }
    final area = await ApiService.getOperatorArea();
    if (area == null || !mounted) return;
    if (area.city.isEmpty && area.state.isEmpty) return;
    setState(() {
      if (_cityController.text.trim().isEmpty && area.city.isNotEmpty) {
        _cityController.text = area.city;
      }
      if (_stateController.text.trim().isEmpty && area.state.isNotEmpty) {
        _stateController.text = area.state;
      }
    });
  }

  @override
  void dispose() {
    _fullNameController.dispose();
    _mobileController.dispose();
    _occupationController.dispose();
    _certNoController.dispose();
    _locationController.dispose();
    _cityController.dispose();
    _stateController.dispose();
    _pincodeController.dispose();
    _aadhaarController.dispose();
    _disabilityPctController.dispose();
    _dobController.dispose();
    super.dispose();
  }

  static String _formatDob(DateTime d) =>
      '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}/${d.year}';

  DateTime? _parseDob(String? v) {
    if (v == null) return null;
    final parts = v.split('-');
    if (parts.length < 3) return null;
    final y = int.tryParse(parts[0]);
    final m = int.tryParse(parts[1]);
    final d = int.tryParse(parts[2]);
    if (y == null || m == null || d == null) return null;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    return DateTime(y, m, d);
  }

  Future<void> _loadNgos() async {
    try {
      final list = await ApiService.getList('/ngos/options');
      if (!mounted) return;
      setState(() {
        _ngos
          ..clear()
          ..addAll(list.map((e) => Map<String, dynamic>.from(e)));
      });
    } catch (_) {
      // Dropdown stays empty; the selected NGO id is preserved from the record.
    }
  }

  /// What is already on file. Best-effort: a failure here only costs the
  /// "already filed" markers, never the ability to fill something in.
  Future<void> _loadExistingFiles() async {
    final id = widget.beneficiary['id'];
    if (id == null) {
      if (mounted) setState(() => _loadingFiles = false);
      return;
    }
    try {
      final results = await Future.wait([
        ApiService.getList('/beneficiaries/$id/documents'),
        ApiService.get('/biometrics/beneficiary/$id'),
      ]);
      if (!mounted) return;
      final docs = results[0] as List<dynamic>;
      final counts = <String, int>{};
      final latest = <String, Map<String, dynamic>>{};
      for (final d in docs.whereType<Map>()) {
        final t = d['document_type']?.toString() ?? '';
        if (t.isEmpty) continue;
        counts[t] = (counts[t] ?? 0) + 1;
        final mapped = Map<String, dynamic>.from(d);
        final current = latest[t];
        final currentAt = current?['uploaded_at']?.toString() ?? '';
        final thisAt = mapped['uploaded_at']?.toString() ?? '';
        if (current == null || thisAt.compareTo(currentAt) >= 0) {
          latest[t] = mapped;
        }
      }
      final bio = results[1] as Map<String, dynamic>;
      final fingers = (bio['enrolled_fingers'] as List?) ?? const [];
      setState(() {
        _existingDocCounts
          ..clear()
          ..addAll(counts);
        _existingDocLatest
          ..clear()
          ..addAll(latest);
        _enrolledFingers
          ..clear()
          ..addAll(fingers
              .whereType<Map>()
              .map((e) => e['finger_position']?.toString() ?? '')
              .where((e) => e.isNotEmpty));
        _loadingFiles = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loadFilesError =
            e.toString().replaceFirst('Exception: ', '');
        _loadingFiles = false;
      });
    }
    _loadFingerprintImages(id);
  }

  /// All enrolled fingerprint images from the server.
  Future<void> _loadFingerprintImages(Object id) async {
    try {
      final res = await ApiService.get('/beneficiaries/$id/fingerprint-images');
      final images = res['images'];
      if (images is! List || !mounted) return;
      setState(() {
        _fingerprintImages
          ..clear()
          ..addAll(
            images
                .whereType<Map>()
                .map((e) => Map<String, dynamic>.from(e))
                .where((e) =>
                    (e['image']?.toString().isNotEmpty ?? false)),
          );
      });
    } catch (_) {
      // No images is fine — the record may have no fingerprints yet.
    }
  }

  /// Deletes a document already filed on the record (with a confirm step).
  Future<void> _deleteExistingDoc(
    Map<String, dynamic> existing,
    _PendingDoc doc,
  ) async {
    final id = existing['id']?.toString() ?? '';
    if (id.isEmpty || _loading) return;

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete document'),
        content: Text('Remove ${doc.label} from this record?'),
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
    if (confirmed != true || !mounted) return;

    setState(() => _loading = true);
    try {
      await ApiService.delete('/beneficiaries/documents/$id');
      if (!mounted) return;
      await _loadExistingFiles();
      if (mounted) {
        showAppSnackbar(context, '${doc.label} deleted', success: true);
      }
    } catch (e) {
      if (mounted) {
        showAppSnackbar(context, 'Could not delete: $e', error: true);
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  static String _fingerLabel(String position) {
    final parts = position.split('_');
    if (parts.length < 2) return position;
    final side = parts.first == 'LEFT' ? 'Left' : 'Right';
    final finger = parts.sublist(1).join(' ').toLowerCase();
    return '$side $finger';
  }

  String _docTypeId(_DocType type) {
    switch (type) {
      case _DocType.aadhaar:
        return _docAadhaar;
      case _DocType.udid:
        return _docUdid;
      case _DocType.disability:
        return _docDisability;
    }
  }

  int _existingCount(_DocType type) {
    if (type == _DocType.udid) {
      return (_existingDocCounts[_docUdid] ?? 0) +
          (_existingDocCounts[_docDisability] ?? 0);
    }
    return _existingDocCounts[_docTypeId(type)] ?? 0;
  }

  bool _docFiled(_PendingDoc doc) =>
      doc.base64 != null || _existingCount(doc.type) > 0;

  // ---- Documents ----------------------------------------------------------

  Future<void> _uploadDocument() async {
    if (_loading) return;
    final pending = _docs.where((d) => d.base64 == null).toList();
    if (pending.isEmpty) {
      showAppSnackbar(context, 'All three documents are attached.',
          warning: true);
      return;
    }
    final selected = await showModalBottomSheet<_DocType>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(24, 8, 24, 6),
              child: Text(
                'Upload document',
                style: TextStyle(
                  fontSize: 18,
                  fontWeight: FontWeight.w700,
                  color: AppColors.textPrimary,
                ),
              ),
            ),
            const Padding(
              padding: EdgeInsets.fromLTRB(24, 8, 24, 14),
              child: Text(
                'Choose a document to add to this record',
                style: TextStyle(
                    fontSize: 13, height: 1.4, color: AppColors.textSecondary),
              ),
            ),
            ...pending.map((d) => ListTile(
                  leading: Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      color: AppColors.primaryBlueSoft,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    alignment: Alignment.center,
                    child: Icon(
                      _existingCount(d.type) > 0
                          ? LucideIcons.checkCircle
                          : LucideIcons.camera,
                      size: 20,
                      color: AppColors.primaryBlue,
                    ),
                  ),
                  title: Text(
                    d.label,
                    style: const TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: AppColors.textPrimary,
                    ),
                  ),
                  subtitle: Text(
                    _existingCount(d.type) > 0
                        ? '${_existingCount(d.type)} already on file — add another'
                        : 'Not on file yet',
                    style: const TextStyle(
                        fontSize: 12, color: AppColors.textSecondary),
                  ),
                  trailing: const Icon(LucideIcons.chevronRight,
                      color: AppColors.textTertiary),
                  onTap: () => Navigator.of(context).pop(d.type),
                )),
            Padding(
              padding: const EdgeInsets.fromLTRB(24, 8, 24, 20),
              child: OutlinedButton(
                onPressed: () => Navigator.of(ctx).pop(),
                style: OutlinedButton.styleFrom(
                  minimumSize: const Size(0, 48),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                ),
                child: const Text('Cancel'),
              ),
            ),
          ],
        ),
      ),
    );
    if (selected == null || !mounted) return;

    final result = await Navigator.push<Map<String, dynamic>>(
      context,
      MaterialPageRoute(builder: (_) => const DocumentCapturePage()),
    );
    if (result == null || !mounted) return;
    setState(() {
      final doc = _docs.firstWhere((d) => d.type == selected);
      doc.base64 = result['base64']?.toString();
      doc.name = result['name']?.toString() ?? 'scanned_document.jpg';
    });
    if (selected == _DocType.aadhaar) {
      await _scrapeAadhaarDoc();
    }
  }

  /// A newly attached Aadhaar card fills any field that is still empty, without
  /// overwriting what the operator (or the import) already put in.
  Future<void> _scrapeAadhaarDoc() async {
    final base64 = _docs.firstWhere((d) => d.type == _DocType.aadhaar).base64;
    if (base64 == null || base64.isEmpty) return;
    try {
      final compact = await compute(_compactJpeg, base64);
      final fields = await ApiService.parseAadhaarPhoto(compact);
      if (!mounted) return;
      final filled = <String>[];
      setState(() {
        void fillIfEmpty(String key, TextEditingController c, String? value) {
          if (c.text.trim().isNotEmpty) return;
          final v = value?.trim();
          if (v == null || v.isEmpty) return;
          c.text = v;
          filled.add(key);
        }

        fillIfEmpty('name', _fullNameController, fields['name']?.toString());
        fillIfEmpty('location', _locationController,
            fields['address_line_1']?.toString());
        fillIfEmpty('city', _cityController, fields['city']?.toString());
        fillIfEmpty('state', _stateController, fields['state']?.toString());
        fillIfEmpty('aadhaar', _aadhaarController,
            fields['aadhaar_number']?.toString());
        final pin = fields['pincode']?.toString();
        if (pin != null && pin.trim().isNotEmpty) {
          fillIfEmpty('pincode', _pincodeController,
              pin.replaceAll(RegExp(r'[^0-9]'), ''));
        }
        final dob = fields['dob']?.toString();
        if (_dob == null && dob != null && dob.length >= 10) {
          final parsed = _parseDob(dob.substring(0, 10));
          if (parsed != null) {
            _dob = parsed;
            _dobController.text = _formatDob(parsed);
            filled.add('dob');
          }
        }
        final gender = fields['gender']?.toString();
        if (_gender == null && gender != null && gender.trim().isNotEmpty) {
          _gender = _normalize(_genders, gender);
          filled.add('gender');
        }
      });
      showAppSnackbar(
        context,
        filled.isEmpty
            ? 'Aadhaar attached. Everything it shows is already filled in.'
            : 'Aadhaar filled in: ${filled.join(', ')}. Please review.',
        success: filled.isNotEmpty,
        warning: filled.isEmpty,
      );
    } catch (e) {
      if (mounted) {
        showAppSnackbar(
          context,
          'Aadhaar attached, but details could not be read: $e',
          warning: true,
        );
      }
    }
  }

  // ---- Save ---------------------------------------------------------------

  Future<void> _submit() async {
    if (_loading) return;
    if (!_formKey.currentState!.validate()) return;
    setState(() => _loading = true);

    // If a new photo was captured, upload it to S3 first and replace the
    // inline data URL with the returned public URL.
    if (_photo != null &&
        _photo!.startsWith('data:image') &&
        _photoBase64 != null &&
        _photoBase64!.isNotEmpty) {
      final id = widget.beneficiary['id'];
      try {
        final res = await ApiService.post(
          '/beneficiaries/$id/photo',
          body: {'file_base64': _photoBase64, 'mime_type': 'image/jpeg'},
          timeout: const Duration(minutes: 2),
        );
        final url = res['file_url']?.toString();
        if (url != null && url.isNotEmpty) {
          _photo = url;
          _photoBase64 = null;
        }
      } catch (e) {
        if (mounted) {
          setState(() => _loading = false);
          showAppSnackbar(context, 'Photo upload failed: $e', error: true);
        }
        return;
      }
    }

    final body = <String, dynamic>{};
    if (_fullNameController.text.trim().isNotEmpty) {
      body['full_name'] = _fullNameController.text.trim();
    }
    if (_mobileController.text.trim().isNotEmpty) {
      body['mobile'] = _mobileController.text.trim();
    }
    if (_dob != null) {
      body['date_of_birth'] =
          '${_dob!.year.toString().padLeft(4, '0')}-${_dob!.month.toString().padLeft(2, '0')}-${_dob!.day.toString().padLeft(2, '0')}';
    }
    if (_gender != null) body['gender'] = _gender;
    if (_beneficiaryType != null) body['beneficiary_type'] = _beneficiaryType;
    if (_occupationController.text.trim().isNotEmpty) {
      body['occupation'] = _occupationController.text.trim();
    }
    if (_locationController.text.trim().isNotEmpty) {
      body['address_line_1'] = _locationController.text.trim();
    }
    if (_cityController.text.trim().isNotEmpty) {
      body['city'] = _cityController.text.trim();
    }
    if (_stateController.text.trim().isNotEmpty) {
      body['state'] = _stateController.text.trim();
    }
    if (_photo != null && _photo!.isNotEmpty) {
      body['photo'] = _photo;
    }
    if (_pincodeController.text.trim().isNotEmpty) {
      body['pincode'] = _pincodeController.text.trim();
    }
    if (_aadhaarController.text.trim().isNotEmpty) {
      body['aadhaar_number'] = _aadhaarController.text.trim();
    }
    if (_selectedNgoId != null) body['ngo_id'] = _selectedNgoId;
    final disabilityPct = int.tryParse(_disabilityPctController.text.trim());
    final certNo = _certNoController.text.trim();
    if (_disabilityType != null ||
        disabilityPct != null ||
        certNo.isNotEmpty) {
      body['disabilities'] = [
        {
          'disability_type': _disabilityType ?? 'General',
          'disability_percentage': disabilityPct,
          'certificate_available': certNo.isNotEmpty ||
              _docs.firstWhere((d) => d.type == _DocType.udid).base64 != null ||
              _existingCount(_DocType.udid) > 0,
          if (certNo.isNotEmpty) 'certificate_number': certNo,
        },
      ];
    }

    final id = widget.beneficiary['id'];
    final problems = <String>[];
    Map<String, dynamic> updated = widget.beneficiary;

    try {
      final result = await ApiService.patch('/beneficiaries/$id', body: body);
      updated = Map<String, dynamic>.from(
          result['beneficiary'] ?? widget.beneficiary);

      // Documents go up one at a time, the way the registration page does it.
      for (final doc in _docs.where((d) => d.base64 != null)) {
        var ok = false;
        for (var attempt = 1; attempt <= 3 && !ok; attempt++) {
          try {
            await ApiService.post(
              '/beneficiaries/$id/documents',
              body: {
                'document_type': _docTypeId(doc.type),
                'file_base64': doc.base64,
                'mime_type': 'image/jpeg',
                'file_name': doc.name ?? 'scanned_document.jpg',
              },
              timeout: const Duration(minutes: 2),
            );
            ok = true;
          } catch (_) {
            if (attempt < 3) {
              await Future<void>.delayed(
                  Duration(milliseconds: 800 * attempt));
            }
          }
        }
        if (!ok) problems.add('Could not upload ${doc.label}');
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _loading = false);
      showAppSnackbar(
          context, e.toString().replaceFirst('Exception: ', ''), error: true);
      return;
    }

    if (!mounted) return;
    setState(() {
      _loading = false;
      for (final doc in _docs) {
        doc.base64 = null;
        doc.name = null;
      }
    });

    if (problems.isEmpty) {
      showAppSnackbar(context, 'Beneficiary updated', success: true);
    } else {
      showAppSnackbar(
          context, 'Saved. ${problems.join('. ')}', warning: true);
    }
    Navigator.of(context).pop(updated);
  }

  // ---- Form ---------------------------------------------------------------

  Future<void> _pickDob() async {
    final now = DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: _dob ?? DateTime(now.year - 30),
      firstDate: DateTime(1900),
      lastDate: now,
    );
    if (picked != null) {
      setState(() {
        _dob = picked;
        _dobController.text = _formatDob(picked);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final embedded = widget.embedded;
    // Same flat field style as the registration sheet: filled soft fields,
    // no outlines at rest, one blue focus ring.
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
    return Theme(
      data: cleanTheme,
      child: Scaffold(
        backgroundColor: embedded ? Colors.transparent : AppTheme.background,
        appBar: embedded
            ? null
            : AppBar(title: const Text('Complete Record')),
        body: Column(
          children: [
            Expanded(
              child: Form(
                key: _formKey,
                child: ListView(
                  padding: EdgeInsets.fromLTRB(
                    embedded ? 20 : 24,
                    embedded ? 12 : 8,
                    embedded ? 20 : 24,
                    24,
                  ),
                  children: [
                    _identityRow(),
                    const SizedBox(height: 18),
                    TextFormField(
                      controller: _fullNameController,
                      decoration:
                          const InputDecoration(labelText: 'Full Name *'),
                      textCapitalization: TextCapitalization.words,
                      enabled: !_loading,
                      validator: (v) => (v == null || v.trim().isEmpty)
                          ? 'Full name is required'
                          : null,
            ),
            const SizedBox(height: 16),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: DropdownButtonFormField2<String>(
                    valueListenable: ValueNotifier<String?>(
                      _ngoIdSet().contains(_selectedNgoId)
                          ? _selectedNgoId
                          : null,
                    ),
                    decoration: const InputDecoration(labelText: 'NGO *'),
                    hint: const Text('Select NGO'),
                    items: _ngoItems(),
                    isExpanded: true,
                    onChanged: _loading
                        ? null
                        : (v) => setState(() => _selectedNgoId = v),
                    validator: (v) => v == null ? 'Select NGO' : null,
                    iconStyleData: const IconStyleData(
                      iconSize: 18,
                      icon: Icon(
                        LucideIcons.chevronDown,
                        size: 18,
                        color: AppColors.textSecondary,
                      ),
                    ),
                    dropdownStyleData: const DropdownStyleData(
                      maxHeight: 260,
                      decoration: BoxDecoration(
                        borderRadius:
                            BorderRadius.all(Radius.circular(12)),
                      ),
                    ),
                    menuItemStyleData: const MenuItemStyleData(
                      padding: EdgeInsets.symmetric(horizontal: 12),
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: TextFormField(
                    controller: _mobileController,
                    decoration: const InputDecoration(
                      labelText: 'Mobile Number',
                      counterText: '',
                    ),
                    keyboardType: TextInputType.phone,
                    maxLength: 10,
                    enabled: !_loading,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 16),
            // Stacks on narrow phones so neither field gets squeezed.
            LayoutBuilder(
              builder: (context, box) {
                final genderField = DropdownButtonFormField2<String>(
                  valueListenable: ValueNotifier<String?>(_gender),
                  decoration: const InputDecoration(labelText: 'Gender'),
                  hint: const Text('Select'),
                  items: _genderItems()
                      .map((g) => DropdownItem<String>(
                            value: g,
                            child: Text(g, overflow: TextOverflow.ellipsis),
                          ))
                      .toList(),
                  isExpanded: true,
                  onChanged: _loading
                      ? null
                      : (v) => setState(() => _gender = v),
                  iconStyleData: const IconStyleData(
                    iconSize: 18,
                    icon: Icon(
                      LucideIcons.chevronDown,
                      size: 18,
                      color: AppColors.textSecondary,
                    ),
                  ),
                  dropdownStyleData: const DropdownStyleData(
                    maxHeight: 220,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.all(Radius.circular(12)),
                    ),
                  ),
                  menuItemStyleData: const MenuItemStyleData(
                    padding: EdgeInsets.symmetric(horizontal: 12),
                  ),
                );
                final dobField = GestureDetector(
                  onTap: _loading ? null : _pickDob,
                  child: AbsorbPointer(
                    child: TextFormField(
                      controller: _dobController,
                      readOnly: true,
                      decoration: const InputDecoration(
                        labelText: 'Date of Birth',
                        hintText: 'Select date',
                        suffixIcon: Icon(LucideIcons.calendar, size: 18),
                      ),
                    ),
                  ),
                );
                if (box.maxWidth < 320) {
                  return Column(
                    children: [
                      genderField,
                      const SizedBox(height: 16),
                      dobField,
                    ],
                  );
                }
                return Row(
                  children: [
                    Expanded(child: genderField),
                    const SizedBox(width: 12),
                    Expanded(child: dobField),
                  ],
                );
              },
            ),
            const SizedBox(height: 16),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: TextFormField(
                    controller: _occupationController,
                    decoration:
                        const InputDecoration(labelText: 'Occupation'),
                    textCapitalization: TextCapitalization.words,
                    enabled: !_loading,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: TextFormField(
                    controller: _aadhaarController,
                    decoration: const InputDecoration(
                      labelText: 'Aadhaar Number',
                      counterText: '',
                    ),
                    keyboardType: TextInputType.number,
                    maxLength: 12,
                    enabled: !_loading,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 16),
            TextFormField(
              controller: _locationController,
              decoration: const InputDecoration(
                labelText: 'Location / Description',
                hintText: 'House, street, landmark…',
                alignLabelWithHint: true,
              ),
              textCapitalization: TextCapitalization.sentences,
              minLines: 3,
              maxLines: 5,
              enabled: !_loading,
            ),
            const SizedBox(height: 16),
            Row(
              children: [
                Expanded(
                  child: TextFormField(
                    controller: _cityController,
                    decoration: const InputDecoration(labelText: 'City'),
                    textCapitalization: TextCapitalization.words,
                    enabled: !_loading,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: TextFormField(
                    controller: _stateController,
                    decoration: const InputDecoration(labelText: 'State'),
                    textCapitalization: TextCapitalization.words,
                    enabled: !_loading,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 16),
            TextFormField(
              controller: _pincodeController,
              decoration:
                  const InputDecoration(labelText: 'Pincode', counterText: ''),
              keyboardType: TextInputType.number,
              maxLength: 6,
              enabled: !_loading,
            ),
            const SizedBox(height: 16),

            // Disability — optional, because an imported record may legitimately
            // not have it yet and the operator may be here for another reason.
            DropdownButtonFormField2<String>(
              valueListenable: ValueNotifier<String?>(_disabilityType),
              decoration: const InputDecoration(
                labelText: 'Disability Type',
              ),
              hint: const Text('Select'),
              items: _disabilityItems()
                  .map((t) => DropdownItem<String>(
                        value: t,
                        child: Text(t, overflow: TextOverflow.ellipsis),
                      ))
                  .toList(),
              isExpanded: true,
              onChanged: _loading
                  ? null
                  : (v) => setState(() => _disabilityType = v),
              iconStyleData: const IconStyleData(
                iconSize: 18,
                icon: Icon(
                  LucideIcons.chevronDown,
                  size: 18,
                  color: AppColors.textSecondary,
                ),
              ),
              dropdownStyleData: const DropdownStyleData(
                maxHeight: 260,
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.all(Radius.circular(12)),
                ),
              ),
              menuItemStyleData: const MenuItemStyleData(
                padding: EdgeInsets.symmetric(horizontal: 12),
              ),
            ),
            const SizedBox(height: 16),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  flex: 3,
                  child: TextFormField(
                    controller: _certNoController,
                    decoration: const InputDecoration(
                      labelText: 'UDID / Certificate No.',
                    ),
                    textCapitalization: TextCapitalization.characters,
                    enabled: !_loading,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  flex: 2,
                  child: TextFormField(
                    controller: _disabilityPctController,
                    decoration: const InputDecoration(
                      labelText: 'Percentage (%)',
                      counterText: '',
                    ),
                    keyboardType: TextInputType.number,
                    maxLength: 3,
                    enabled: !_loading,
                    validator: (v) {
                      final raw = (v ?? '').trim();
                      if (raw.isEmpty) return null;
                      final n = int.tryParse(raw);
                      if (n == null || n < 1 || n > 100) {
                        return 'Enter 1-100';
                      }
                      return null;
                    },
                  ),
                ),
              ],
            ),
            const SizedBox(height: 22),

            // Documents
            ..._documentsSection(),
            const SizedBox(height: 22),

            // Fingerprints
            _fingerprintsSection(),
          ],
        ),
      ),
      ),
            _saveBar(),
          ],
        ),
      ),
    );
  }

  /// Plain identity strip (no card container): photo avatar, name and code.
  Widget _identityRow() {
    final has = _photo != null && _photo!.isNotEmpty;
    final name = _fullNameController.text.trim();
    final code = _code;
    return Row(
      children: [
        GestureDetector(
          onTap: _loading ? null : _pickPhoto,
          child: Stack(
            clipBehavior: Clip.none,
            children: [
              Container(
                width: 64,
                height: 64,
                padding: const EdgeInsets.all(2),
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: AppColors.primaryBlueSoft,
                  border: Border.all(
                    color: AppColors.statMembersBorder,
                    width: 1.5,
                  ),
                ),
                child: ClipOval(child: _photoPreview(size: 60)),
              ),
              Positioned(
                right: -2,
                bottom: -2,
                child: Container(
                  width: 24,
                  height: 24,
                  decoration: BoxDecoration(
                    color: AppColors.primaryBlue,
                    shape: BoxShape.circle,
                    border: Border.all(color: Colors.white, width: 2),
                  ),
                  child: const Icon(
                    LucideIcons.camera,
                    size: 12,
                    color: Colors.white,
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(width: 14),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                name.isEmpty ? 'Name not filled' : name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: AppColors.textPrimary,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                code.isEmpty ? 'No beneficiary code' : code,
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
        TextButton(
          onPressed: _loading ? null : _pickPhoto,
          style: TextButton.styleFrom(
            padding: const EdgeInsets.symmetric(horizontal: 10),
            minimumSize: const Size(0, 34),
            backgroundColor: AppColors.primaryBlueSoft,
            foregroundColor: AppColors.addBeneficiaryText,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(10),
            ),
          ),
          child: Text(
            has ? 'Change' : 'Add photo',
            style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700),
          ),
        ),
      ],
    );
  }

  /// Sticky footer so Save stays visible while the form scrolls.
  Widget _saveBar() {
    return Container(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
      color: AppColors.background,
      child: SizedBox(
        width: double.infinity,
        child: ElevatedButton.icon(
          onPressed: _loading ? null : _submit,
          icon: _loading
              ? const SkeletonBox(
                  width: 16,
                  height: 16,
                  borderRadius: 5,
                  baseColor: Colors.white24,
                  shineColor: Colors.white,
                )
              : const Icon(Icons.save_outlined, size: 18),
          label: Text(_loading ? 'Saving...' : 'Save Record'),
        ),
      ),
    );
  }


  // ---- Photo --------------------------------------------------------------

  /// Captures the beneficiary's photo with the plain camera (no document scan
  /// effect) and stores it small enough to keep in the record's `photo` column.
  Future<void> _pickPhoto() async {
    if (_loading) return;
    final bytes = await Navigator.push<Uint8List>(
      context,
      MaterialPageRoute(
        builder: (_) => const CameraCapturePage(
          hint: 'Frame the face and capture',
          captureLabel: 'Capture Photo',
        ),
      ),
    );
    if (bytes == null || bytes.isEmpty || !mounted) return;
    try {
      final dataUrl = await compute(photoDataUrl, bytes);
      if (!mounted) return;
      final comma = dataUrl.indexOf(',');
      setState(() {
        _photo = dataUrl;
        _photoBase64 = comma == -1 ? dataUrl : dataUrl.substring(comma + 1);
      });
    } catch (e) {
      if (!mounted) return;
      showAppSnackbar(context, 'Could not use that photo: $e', error: true);
    }
  }

  /// Handles both inline data URLs and server URLs for the stored photo.
  Widget _photoPreview({double size = 64}) {
    final photo = _photo;
    if (photo == null || photo.isEmpty) return PhotoPlaceholder(size: size);
    if (isInlinePhoto(photo)) {
      return Image.memory(
        dataUrlBytes(photo),
        width: size,
        height: size,
        fit: BoxFit.cover,
        gaplessPlayback: true,
        errorBuilder: (_, _, _) => PhotoPlaceholder(size: size),
      );
    }
    return Image.network(
      resolveMediaUrl(photo),
      width: size,
      height: size,
      fit: BoxFit.cover,
      errorBuilder: (_, _, _) => PhotoPlaceholder(size: size),
    );
  }

  List<Widget> _documentsSection() {
    if (_loadingFiles) {
      return [
        IntrinsicHeight(
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Expanded(child: _docSkeletonTile()),
              const SizedBox(width: 10),
              Expanded(child: _docSkeletonTile()),
            ],
          ),
        ),
      ];
    }
    final canUpload = !_docs.every(_docFiled);

    return [
      if (_loadFilesError != null)
        Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: Text(
            'Could not check documents already on file ($_loadFilesError). '
            'You can still add one below.',
            style: const TextStyle(
              fontSize: 11.5,
              color: AppColors.textSecondary,
            ),
          ),
        ),
      LayoutBuilder(
        builder: (context, box) {
          if (box.maxWidth < 300) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (var i = 0; i < _docs.length; i++) ...[
                  if (i > 0) const SizedBox(height: 10),
                  _docStatusRow(_docs[i]),
                ],
              ],
            );
          }
          return IntrinsicHeight(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (var i = 0; i < _docs.length; i++) ...[
                  if (i > 0) const SizedBox(width: 10),
                  Expanded(child: _docStatusRow(_docs[i])),
                ],
              ],
            ),
          );
        },
      ),
      if (canUpload) ...[
        const SizedBox(height: 10),
        SizedBox(
          width: double.infinity,
          child: OutlinedButton.icon(
            onPressed: _loading ? null : _uploadDocument,
            style: OutlinedButton.styleFrom(
              minimumSize: const Size(0, 46),
              backgroundColor: AppColors.primaryBlueSoft,
              foregroundColor: AppColors.addBeneficiaryText,
              side: BorderSide.none,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            icon: const Icon(Icons.upload_file_rounded, size: 18),
            label: const Text(
              'Upload document',
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
            ),
          ),
        ),
      ],
    ];
  }

  Widget _docSkeletonTile() {
    return Container(
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.divider),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const SkeletonBox(
            width: double.infinity,
            height: 86,
            borderRadius: 12,
          ),
          const SizedBox(height: 8),
          const Align(
            alignment: Alignment.centerLeft,
            child: SkeletonBox(width: 52, height: 16, borderRadius: 20),
          ),
        ],
      ),
    );
  }

  Widget _docStatusRow(_PendingDoc doc) {
    final attached = doc.base64 != null && doc.base64!.isNotEmpty;
    final existing = _existingCount(doc.type);
    final filed = attached || existing > 0;

    Map<String, dynamic>? existingDoc;
    if (doc.type == _DocType.udid) {
      existingDoc =
          _existingDocLatest[_docUdid] ?? _existingDocLatest[_docDisability];
    } else {
      existingDoc = _existingDocLatest[_docTypeId(doc.type)];
    }

    final subtitle = attached
        ? 'Ready to upload'
        : existing > 0
            ? 'On file'
            : 'Missing';
    final statusColor = filed ? AppColors.successGreen : AppColors.warning;

    return Stack(
      clipBehavior: Clip.none,
      children: [
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(8),
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: AppColors.divider),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              ClipRRect(
                borderRadius: BorderRadius.circular(12),
                child: SizedBox(
                  height: 86,
                  child: _docPreview(doc, existingDoc),
                ),
              ),
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                  decoration: BoxDecoration(
                    color: filed
                        ? AppColors.successGreenSoft
                        : const Color(0xFFFFF7E6),
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Text(
                    subtitle,
                    style: TextStyle(
                      fontSize: 9.5,
                      fontWeight: FontWeight.w600,
                      color: statusColor,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
        if (attached || existingDoc != null)
          Positioned(
            right: 8,
            top: 8,
            child: Material(
              color: AppColors.surface,
              shape: const CircleBorder(),
              elevation: 2,
              shadowColor: const Color(0x33111827),
              child: InkWell(
                customBorder: const CircleBorder(),
                onTap: _loading
                    ? null
                    : () {
                        if (attached) {
                          setState(() {
                            doc.base64 = null;
                            doc.name = null;
                          });
                        } else if (existingDoc != null) {
                          _deleteExistingDoc(existingDoc, doc);
                        }
                      },
                child: Container(
                  width: 28,
                  height: 28,
                  alignment: Alignment.center,
                  child: const Icon(
                    Icons.close,
                    size: 15,
                    color: AppColors.textSecondary,
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }

  /// Full-width preview of the document (new scan or the one on file). Falls
  /// back to a file icon when nothing has been captured yet.
  Widget _docPreview(_PendingDoc doc, Map<String, dynamic>? existingDoc) {
    Widget? image;
    if (doc.base64 != null && doc.base64!.isNotEmpty) {
      image = Image.memory(
        base64Decode(doc.base64!),
        fit: BoxFit.cover,
        errorBuilder: (_, _, _) => const SizedBox.shrink(),
      );
    } else {
      final url = existingDoc?['file_url']?.toString() ?? '';
      if (url.isNotEmpty) {
        image = Image.network(
          resolveMediaUrl(url),
          fit: BoxFit.cover,
          errorBuilder: (_, _, _) => const SizedBox.shrink(),
        );
      }
    }
    return Container(
      color: AppColors.primaryBlueSoft,
      alignment: Alignment.center,
      child: image ??
          const Icon(
            Icons.description_outlined,
            size: 30,
            color: AppColors.primaryBlue,
          ),
    );
  }

  Widget _fingerprintsSection() {
    if (_loadingFiles) {
      return SizedBox(
        height: 92,
        child: Row(
          children: [
            for (var i = 0; i < 4; i++) ...[
              if (i > 0) const SizedBox(width: 14),
              Column(
                children: [
                  const SkeletonBox(
                    width: 62,
                    height: 62,
                    borderRadius: 31,
                  ),
                  const SizedBox(height: 6),
                  SkeletonBox(
                    width: i == 3 ? 28 : 52,
                    height: 9,
                    borderRadius: 4,
                  ),
                ],
              ),
            ],
          ],
        ),
      );
    }
    if (_code.isEmpty) {
      return const Text(
        'This record has no beneficiary code, so fingerprints cannot be '
        'enrolled against it yet.',
        style: TextStyle(fontSize: 12, color: AppColors.textSecondary),
      );
    }

    final shown = _fingerprintImages.take(3).toList();
    final leftOut = kFingerPositions
        .where((f) => !_enrolledFingers.contains(f))
        .toList();

    return SizedBox(
      height: 92,
      child: ListView(
        scrollDirection: Axis.horizontal,
        physics: const BouncingScrollPhysics(),
        children: [
          for (final f in shown) ...[
            _fingerCircle(f),
            const SizedBox(width: 14),
          ],
          _addFingerCircle(leftOut),
        ],
      ),
    );
  }

  Widget _fingerCircle(Map<String, dynamic> f) {
    final image = f['image']?.toString() ?? '';
    final label = _fingerLabel(f['finger_position']?.toString() ?? '');
    return Column(
      children: [
        Container(
          width: 62,
          height: 62,
          decoration: const BoxDecoration(
            shape: BoxShape.circle,
            color: AppColors.primaryBlueSoft,
          ),
          child: ClipOval(
            child: Image.memory(
              dataUrlBytes(image),
              fit: BoxFit.cover,
              gaplessPlayback: true,
              errorBuilder: (_, _, _) => const Icon(
                LucideIcons.fingerprint,
                size: 24,
                color: AppColors.textTertiary,
              ),
            ),
          ),
        ),
        const SizedBox(height: 6),
        SizedBox(
          width: 68,
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: const TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w600,
              color: AppColors.textSecondary,
            ),
          ),
        ),
      ],
    );
  }

  Widget _addFingerCircle(List<String> leftOut) {
    final enabled = leftOut.isNotEmpty;
    return GestureDetector(
      onTap: enabled ? () => _pickFingerToAdd(leftOut) : null,
      child: Column(
        children: [
          Container(
            width: 62,
            height: 62,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: enabled
                  ? AppColors.primaryBlueSoft
                  : const Color(0xFFF1F3F6),
            ),
            child: Icon(
              LucideIcons.userPlus,
              size: 22,
              color:
                  enabled ? AppColors.primaryBlue : AppColors.textTertiary,
            ),
          ),
          const SizedBox(height: 6),
          const SizedBox(
            width: 68,
            child: Text(
              'Add',
              maxLines: 1,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 10,
                fontWeight: FontWeight.w600,
                color: AppColors.textSecondary,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _pickFingerToAdd(List<String> leftOut) async {
    final finger = await showModalBottomSheet<String>(
      context: context,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      sheetAnimationStyle: kSpringSheetStyle,
      builder: (ctx) => Material(
        color: Colors.white,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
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
                const Text(
                  'Add fingerprint',
                  style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w700,
                    color: AppColors.textPrimary,
                  ),
                ),
                const SizedBox(height: 2),
                const Text(
                  'Choose a finger to scan',
                  style: TextStyle(
                    fontSize: 12,
                    color: AppColors.textSecondary,
                  ),
                ),
                const SizedBox(height: 10),
                ...leftOut.map(
                  (f) => ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: Container(
                      width: 38,
                      height: 38,
                      decoration: const BoxDecoration(
                        color: AppColors.primaryBlueSoft,
                        shape: BoxShape.circle,
                      ),
                      child: const Icon(
                        LucideIcons.fingerprint,
                        size: 18,
                        color: AppColors.primaryBlue,
                      ),
                    ),
                    title: Text(
                      _fingerLabel(f),
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: AppColors.textPrimary,
                      ),
                    ),
                    trailing: const Icon(
                      LucideIcons.chevronRight,
                      size: 16,
                      color: AppColors.textTertiary,
                    ),
                    onTap: () => Navigator.of(ctx).pop(f),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );

    if (finger != null && mounted) {
      await _captureFinger(finger);
    }
  }

  Future<void> _captureFinger(String finger) async {
    final id = widget.beneficiary['id'];
    await Navigator.push(
      context,
      MaterialPageRoute(
        builder: (pageCtx) => Scaffold(
          backgroundColor: AppColors.background,
          appBar: AppBar(
            title: Text('Scan ${_fingerLabel(finger)}'),
          ),
          body: SafeArea(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
              child: FingerprintEnrollPanel(
                beneficiaryCode: _code,
                beneficiaryName: _fullNameController.text.trim(),
                alreadyEnrolledFingers: _enrolledFingers,
                initialFinger: finger,
                hidePicker: true,
                onEnrolled: () {
                  if (!_enrolledFingers.contains(finger)) {
                    _enrolledFingers.add(finger);
                  }
                  Navigator.of(pageCtx).pop();
                  if (id != null) _loadFingerprintImages(id);
                },
              ),
            ),
          ),
        ),
      ),
    );
  }

  // ---- NGO dropdown -------------------------------------------------------

  List<String> _ngoIdItems() {
    final ids = <String>[];
    for (final n in _ngos) {
      final id = n['id']?.toString() ?? '';
      if (id.isNotEmpty && !ids.contains(id)) ids.add(id);
    }
    return ids;
  }

  List<DropdownItem<String>> _ngoItems() {
    return [
      for (final id in _ngoIdItems())
        DropdownItem<String>(
          value: id,
          child: Text(_ngoName(id), overflow: TextOverflow.ellipsis),
        ),
    ];
  }

  String _ngoName(String id) {
    for (final n in _ngos) {
      if (n['id']?.toString() == id) return n['name']?.toString() ?? 'NGO';
    }
    return id;
  }

  Set<String> _ngoIdSet() {
    final ids = <String>{};
    for (final n in _ngos) {
      final id = n['id']?.toString() ?? '';
      if (id.isNotEmpty) ids.add(id);
    }
    return ids;
  }
}

class _PendingDoc {
  final _DocType type;
  final String label;
  String? base64;
  String? name;

  _PendingDoc({required this.type, required this.label});
}
