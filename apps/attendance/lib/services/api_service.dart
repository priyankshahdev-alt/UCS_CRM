import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../config.dart';
import 'api_exception.dart';

class ApiService {
  static String get baseUrl => Config.apiBaseUrl;
  static String get _host => Uri.parse(baseUrl).host;

  static const Duration _defaultTimeout = Duration(seconds: 15);
  static const Duration _connectTimeout = Duration(seconds: 10);

  // ---- DNS-over-HTTPS helpers ----
  static String? _cachedIp;
  static DateTime? _cacheExpiry;

  static Future<String> _resolveHost() async {
    if (_cachedIp != null &&
        _cacheExpiry != null &&
        DateTime.now().isBefore(_cacheExpiry!)) {
      return _cachedIp!;
    }

    final host = _host;

    // Try DoH via Cloudflare (bypasses carrier DNS)
    try {
      final dohClient = http.Client();
      try {
        final dohUrl = Uri.parse(
          'https://cloudflare-dns.com/dns-query?name=$host&type=A',
        );
        final resp = await dohClient
            .get(dohUrl, headers: {'accept': 'application/dns-json'})
            .timeout(const Duration(seconds: 5));
        if (resp.statusCode == 200) {
          final data = jsonDecode(resp.body) as Map<String, dynamic>;
          final answers = data['Answer'] as List?;
          if (answers != null) {
            for (final a in answers) {
              final record = a as Map;
              if (record['type'] == 1) {
                final ip = record['data'] as String;
                _cachedIp = ip;
                _cacheExpiry = DateTime.now().add(const Duration(hours: 1));
                return ip;
              }
            }
          }
        }
      } finally {
        dohClient.close();
      }
    } catch (_) {
      // DoH failed — fall through to system DNS
    }

    // Fallback to system DNS
    final results = await InternetAddress.lookup(
      host,
    ).timeout(const Duration(seconds: 5));
    if (results.isNotEmpty) {
      _cachedIp = results[0].address;
      _cacheExpiry = DateTime.now().add(const Duration(hours: 1));
      return results[0].address;
    }

    throw Exception('Could not resolve host: $host');
  }

  static Future<IOClient> _createDohClient() async {
    final ip = await _resolveHost();
    final origHost = _host;

    final httpClient = HttpClient();
    httpClient.connectionFactory = (uri, proxyHost, proxyPort) {
      final port = uri.port;
      Future<Socket> connect() async {
        final socket = await Socket.connect(ip, port).timeout(_connectTimeout);
        if (uri.scheme == 'https') {
          return await SecureSocket.secure(
            socket,
            host: origHost,
          ).timeout(_defaultTimeout);
        }
        return socket;
      }

      return Future.value(ConnectionTask.fromSocket(connect(), () {}));
    };
    return IOClient(httpClient);
  }

  static bool? _preferStandardClient;
  static http.Client? _sharedStandardClient;
  static IOClient? _sharedDohClient;
  static String? _clientBaseUrl;

  static void _resetClientsIfUrlChanged() {
    if (_clientBaseUrl != null && _clientBaseUrl != baseUrl) {
      _sharedStandardClient?.close();
      _sharedDohClient?.close();
      _sharedStandardClient = null;
      _sharedDohClient = null;
      _preferStandardClient = null;
      _cachedIp = null;
      _cacheExpiry = null;
    }
    _clientBaseUrl = baseUrl;
  }

  static Future<http.Client> _createClient() async {
    // Prefer the standard client (uses platform DNS/TLS). Fall back to the
    // DoH + direct-IP client only if normal networking fails. Clients are
    // shared and reused across requests so keep-alive connections are
    // preserved instead of paying a TCP+TLS handshake per request.
    _resetClientsIfUrlChanged();
    if (_preferStandardClient == null) {
      try {
        final probe = http.Client();
        final resp = await probe
            .get(Uri.parse('https://$_host/'), headers: {'accept': 'text/html'})
            .timeout(const Duration(seconds: 8));
        probe.close();
        _preferStandardClient = resp.statusCode >= 200 && resp.statusCode < 600;
      } catch (_) {
        _preferStandardClient = false;
      }
    }
    if (_preferStandardClient == true) {
      return _sharedStandardClient ??= http.Client();
    }
    return _sharedDohClient ??= await _createDohClient();
  }

  /// True only when the backend actually answers `/api/config` with a JSON
  /// body.
  ///
  /// This deliberately does not use a DNS lookup. A DNS lookup is not
  /// connectivity: a stopped ngrok tunnel, a captive portal and a captive
  /// proxy all resolve the hostname happily, and the tunnel then answers
  /// HTTP 200 with a text interstitial. Checking DNS is precisely why punches
  /// were being aimed at a dead endpoint and then lost on the floor.
  static Future<bool> checkConnectivity({
    Duration timeout = const Duration(seconds: 6),
  }) async {
    try {
      final res = await http
          .get(
            Uri.parse('$baseUrl/config'),
            headers: const {'Accept': 'application/json'},
          )
          .timeout(timeout);
      if (res.statusCode != 200) return false;
      // A 200 with an HTML/text body is not a working backend.
      return jsonDecode(res.body) is Map<String, dynamic>;
    } catch (_) {
      return false;
    }
  }

  /// True when the failure is transient — worth queueing for offline replay
  /// rather than showing the worker a rejection they cannot act on.
  static bool isRetryableError(Object error) => isRetryableApiError(error);

  static Future<http.Response> _send(
    Future<http.Response> Function(http.Client client) run, {
    bool skipRefresh = false,
  }) async {
    final client = await _createClient();
    // Shared client is reused across requests — do NOT close it here.
    final res = await run(client).timeout(_defaultTimeout);
    // Access tokens are short-lived. If one lapsed mid-flight, mint a new one
    // now so the user's next action goes through without a visible logout.
    if (!skipRefresh && res.statusCode == 401) {
      await _refreshAccessToken();
    }
    return res;
  }

  static Future<http.Response> _get(
    Uri uri, {
    Map<String, String>? headers,
  }) async {
    return _send((client) => client.get(uri, headers: headers));
  }

  static Future<http.Response> _post(
    Uri uri, {
    Map<String, String>? headers,
    Object? body,
    bool skipRefresh = false,
  }) async {
    return _send(
      (client) => client.post(uri, headers: headers, body: body),
      skipRefresh: skipRefresh,
    );
  }

  static Future<http.Response> _put(
    Uri uri, {
    Map<String, String>? headers,
    Object? body,
  }) async {
    return _send((client) => client.put(uri, headers: headers, body: body));
  }

  static Future<http.Response> _delete(
    Uri uri, {
    Map<String, String>? headers,
  }) async {
    return _send((client) => client.delete(uri, headers: headers));
  }

  static SharedPreferences? _prefs;
  static Future<SharedPreferences> get _prefsInstance async =>
      _prefs ??= await SharedPreferences.getInstance();

  static String? _cachedToken;
  static String? _cachedRefreshToken;
  static DateTime? _accessTokenExpiry;

  static DateTime? _jwtExpiry(String token) {
    try {
      final parts = token.split('.');
      if (parts.length < 2) return null;
      final payload = jsonDecode(
        utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))),
      );
      final exp = payload is Map ? payload['exp'] : null;
      if (exp is num)
        return DateTime.fromMillisecondsSinceEpoch(exp.toInt() * 1000);
    } catch (_) {}
    return null;
  }

  /// Swaps the refresh token for a new short-lived access token.
  static Future<bool> _refreshAccessToken() async {
    if (_refreshing) return false;
    final refresh = await getRefreshToken();
    if (refresh == null || refresh.isEmpty) return false;
    _refreshing = true;
    try {
      final res = await _post(
        Uri.parse('$baseUrl/auth/refresh'),
        headers: {
          'Content-Type': 'application/json',
          'ngrok-skip-browser-warning': 'true',
        },
        body: jsonEncode({'refresh_token': refresh}),
        skipRefresh: true,
      );
      if (res.statusCode != 200) return false;
      final body = jsonDecode(res.body);
      if (body is! Map) return false;
      final token = body['token'];
      if (token is! String || token.isEmpty) return false;
      await saveToken(token);
      final newRefresh = body['refresh_token'];
      if (newRefresh is String && newRefresh.isNotEmpty) {
        await saveRefreshToken(newRefresh);
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      _refreshing = false;
    }
  }

  static bool _refreshing = false;

  /// Refreshes the access token shortly before it expires, so normal requests
  /// never hit a 401 in the first place.
  static Future<void> _ensureFreshToken() async {
    final expiry = _accessTokenExpiry;
    if (expiry == null) return; // no exp claim — nothing to rotate
    if (expiry.isAfter(DateTime.now().add(const Duration(minutes: 5)))) return;
    await _refreshAccessToken();
  }

  static Future<String?> getRefreshToken() async {
    if (_cachedRefreshToken != null) return _cachedRefreshToken;
    final prefs = await _prefsInstance;
    _cachedRefreshToken = prefs.getString('refresh_token');
    return _cachedRefreshToken;
  }

  static Future<void> saveRefreshToken(String token) async {
    _cachedRefreshToken = token;
    final prefs = await _prefsInstance;
    await prefs.setString('refresh_token', token);
  }

  /// Renews the access token at startup when it has lapsed but a refresh token
  /// is still held, so an expired access token never forces a logout.
  ///
  /// Returns false when there is no usable session left. A queued punch must
  /// stay on the device in that case — it should be replayed after login, not
  /// deleted as if the server had rejected it.
  static Future<bool> ensureSession() async {
    // Load the cached token first so `_accessTokenExpiry` is populated before
    // deciding whether a refresh is needed.
    final cachedToken = await getToken();
    final cachedExpiry = _accessTokenExpiry ?? _jwtExpiry(cachedToken ?? '');
    if (cachedToken != null &&
        cachedToken.isNotEmpty &&
        (cachedExpiry == null || cachedExpiry.isAfter(DateTime.now()))) {
      return true;
    }

    final refresh = await getRefreshToken();
    if (refresh == null || refresh.isEmpty) return false;
    await _ensureFreshToken();
    final token = await getToken();
    if (token == null || token.isEmpty) return false;
    final expiry = _accessTokenExpiry ?? _jwtExpiry(token);
    if (expiry == null) return true;
    return expiry.isAfter(DateTime.now());
  }

  static Future<String?> getToken() async {
    if (_cachedToken == null) {
      final prefs = await _prefsInstance;
      _cachedToken = prefs.getString('worker_token');
      _accessTokenExpiry = _cachedToken != null
          ? _jwtExpiry(_cachedToken!)
          : null;
    }
    return _cachedToken;
  }

  static Future<void> saveToken(String token) async {
    _cachedToken = token;
    _accessTokenExpiry = _jwtExpiry(token);
    final prefs = await _prefsInstance;
    await prefs.setString('worker_token', token);
  }

  static Future<void> saveWorkerData(Map<String, dynamic> data) async {
    final prefs = await _prefsInstance;
    await prefs.setString('worker_data', jsonEncode(data));
  }

  static Future<Map<String, dynamic>?> getWorkerData() async {
    final prefs = await _prefsInstance;
    final data = prefs.getString('worker_data');
    if (data != null) return jsonDecode(data);
    return null;
  }

  static bool? _cachedIsAdmin;

  static Future<bool> isNgoAdmin() async {
    final worker = await getWorkerData();
    if (worker == null) return false;
    final role = worker['role']?.toString().toLowerCase();
    final dept = worker['department']?.toString().toLowerCase();
    final admin = role == 'admin' || dept == 'ngo admin';
    _cachedIsAdmin = admin;
    return admin;
  }

  static bool isCachedNgoAdmin() => _cachedIsAdmin ?? false;

  static Future<void> clearAuth() async {
    _cachedToken = null;
    _cachedRefreshToken = null;
    _accessTokenExpiry = null;
    _cachedIsAdmin = null;
    final prefs = await _prefsInstance;
    await prefs.remove('refresh_token');
    await prefs.remove('worker_token');
    await prefs.remove('worker_data');
    final keys = prefs.getKeys().where((k) => k.startsWith('cache_')).toList();
    for (final k in keys) await prefs.remove(k);
  }

  static Future<void> saveLastLoginId(String loginId) async {
    final prefs = await _prefsInstance;
    await prefs.setString('last_login_id', loginId);
  }

  static Future<String?> getLastLoginId() async {
    final prefs = await _prefsInstance;
    return prefs.getString('last_login_id');
  }

  static Future<Map<String, String>> _headers() async {
    await _ensureFreshToken();
    final token = await getToken();
    return {
      'Content-Type': 'application/json',
      'ngrok-skip-browser-warning': 'true',
      if (token != null) 'Authorization': 'Bearer $token',
    };
  }

  static Future<Map<String, dynamic>> login(
    String identifier,
    String password,
  ) async {
    final res = await _post(
      Uri.parse('$baseUrl/auth/worker/login'),
      headers: {
        'Content-Type': 'application/json',
        'ngrok-skip-browser-warning': 'true',
      },
      body: jsonEncode({
        'identifier': identifier,
        'password': password,
        'client': 'attendance',
      }),
      skipRefresh: true,
    );
    try {
      final body = jsonDecode(res.body);
      if (res.statusCode != 200)
        throw Exception(body['message'] ?? 'Login failed');
      return body;
    } on FormatException {
      throw Exception(
        'Server error (${res.statusCode}). Please contact admin.',
      );
    }
  }

  static Future<Map<String, dynamic>> punchIn(
    String code,
    double lat,
    double lng, {
    String? punchMethod,
    DateTime? punchTime,
  }) async {
    final body = {
      'code': code,
      'latitude': lat,
      'longitude': lng,
      if (punchMethod != null) 'punch_method': punchMethod,
      // The instant the QR was scanned. An offline punch is replayed later, so
      // without this the server would stamp the sync time (and the sync day).
      if (punchTime != null) 'punch_time': punchTime.toUtc().toIso8601String(),
    };
    final res = await _post(
      Uri.parse('$baseUrl/attendance/punch-in'),
      headers: await _headers(),
      body: jsonEncode(body),
    );
    return _decodePunchResponse(res, 'Punch in failed');
  }

  static Future<Map<String, dynamic>> punchOut(
    double lat,
    double lng, {
    String? punchMethod,
    DateTime? punchTime,
  }) async {
    final body = {
      'latitude': lat,
      'longitude': lng,
      if (punchMethod != null) 'punch_method': punchMethod,
      if (punchTime != null) 'punch_time': punchTime.toUtc().toIso8601String(),
    };
    final res = await _post(
      Uri.parse('$baseUrl/attendance/punch-out'),
      headers: await _headers(),
      body: jsonEncode(body),
    );
    return _decodePunchResponse(res, 'Punch out failed');
  }

  /// Interprets a punch response without ever escaping as a bare
  /// FormatException.
  ///
  /// The old code ran `jsonDecode(res.body)` unguarded, so a dead tunnel —
  /// which answers HTTP 200 with a text interstitial — threw from the decode
  /// and the punch was dropped. The caller could not tell "I could not read
  /// the server" apart from "the server rejected you", so nothing was queued
  /// and nothing was retried.
  static Map<String, dynamic> _decodePunchResponse(
    http.Response res,
    String fallback,
  ) {
    Map<String, dynamic>? parsed;
    try {
      final decoded = jsonDecode(res.body);
      if (decoded is Map<String, dynamic>) parsed = decoded;
    } on FormatException {
      parsed = null;
    }

    final serverMessage = parsed?['message']?.toString();

    if (res.statusCode == 200 || res.statusCode == 201) {
      // 200 with a non-JSON body is not success — it is an unreachable backend.
      if (parsed == null) {
        throw const ApiException(
          ApiErrorKind.network,
          'The server returned an unreadable response.',
        );
      }
      return parsed;
    }
    if (res.statusCode >= 500) {
      throw ApiException(
        ApiErrorKind.server,
        serverMessage ?? fallback,
        statusCode: res.statusCode,
      );
    }
    // An expired session is not a business rejection. Treat it as retryable so
    // an offline punch is kept until the worker signs in and the queue can be
    // replayed, instead of being silently dropped.
    if (res.statusCode == 401) {
      throw ApiException(
        ApiErrorKind.network,
        serverMessage ?? 'Your session expired. Please sign in again.',
        statusCode: res.statusCode,
      );
    }
    throw ApiException(
      ApiErrorKind.business,
      serverMessage ?? fallback,
      statusCode: res.statusCode,
    );
  }

  static String _todayCacheKey() {
    final now = DateTime.now();
    final dateStr =
        '${now.year}-${now.month.toString().padLeft(2, '0')}-${now.day.toString().padLeft(2, '0')}';
    return 'cache_today_status_$dateStr';
  }

  static Future<Map<String, dynamic>?> getCachedTodayStatus() async {
    final prefs = await _prefsInstance;
    final data = prefs.getString(_todayCacheKey());
    if (data != null) return jsonDecode(data);
    return null;
  }

  static Future<void> _cacheTodayStatus(Map<String, dynamic> data) async {
    final prefs = await _prefsInstance;
    await prefs.setString(_todayCacheKey(), jsonEncode(data));
  }

  static Future<void> cacheTodayStatus(Map<String, dynamic> data) async {
    await _cacheTodayStatus(data);
  }

  static Future<Map<String, dynamic>> getTodayStatus() async {
    final res = await _get(
      Uri.parse('$baseUrl/attendance/today'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get status');
    await _cacheTodayStatus(body);
    return body;
  }

  static Future<List<dynamic>?> getCachedHistory() async {
    final prefs = await _prefsInstance;
    final data = prefs.getString('cache_history');
    if (data != null) return jsonDecode(data);
    return null;
  }

  static Future<void> _cacheHistory(List<dynamic> data) async {
    final prefs = await _prefsInstance;
    await prefs.setString('cache_history', jsonEncode(data));
  }

  static Future<List<dynamic>> getHistory() async {
    final res = await _get(
      Uri.parse('$baseUrl/attendance/history'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get history');
    final list = body is List ? body : [];
    await _cacheHistory(list);
    return list;
  }

  static Future<Map<String, dynamic>> applyLeave(
    Map<String, dynamic> data,
  ) async {
    final res = await _post(
      Uri.parse('$baseUrl/leaves/apply'),
      headers: await _headers(),
      body: jsonEncode(data),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 201)
      throw Exception(body['message'] ?? 'Failed to apply leave');
    return body;
  }

  // ---- Absence proofs (unauthorized-absence grace flow) ----
  static Future<Map<String, dynamic>> getAbsenceProofActionable({
    String? month,
  }) async {
    final uri = Uri.parse(
      '$baseUrl/absence-proofs/actionable'
      '${month != null ? '?month=$month' : ''}',
    );
    final res = await _get(uri, headers: await _headers());
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to load absence proofs')
            : 'Failed to load absence proofs',
      );
    return body is Map ? Map<String, dynamic>.from(body) : <String, dynamic>{};
  }

  static Future<Map<String, dynamic>> uploadAbsenceProof({
    required String date,
    required String proofBase64,
    String mimeType = 'image/jpeg',
    String? leaveId,
  }) async {
    final res = await _post(
      Uri.parse('$baseUrl/absence-proofs'),
      headers: await _headers(),
      body: jsonEncode({
        'date': date,
        'proof_base64': proofBase64,
        'mime_type': mimeType,
        if (leaveId != null) 'leave_id': leaveId,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 201)
      throw Exception(body['message'] ?? 'Failed to upload proof');
    return body;
  }

  static Future<List<dynamic>> getPendingAbsenceProofs() async {
    final res = await _get(
      Uri.parse('$baseUrl/absence-proofs/pending'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch proofs')
            : 'Failed to fetch proofs',
      );
    return (body is Map ? body['proofs'] : null) ?? [];
  }

  static Future<Map<String, dynamic>> reviewAbsenceProof(
    String id,
    String status, {
    String? remark,
  }) async {
    final res = await _put(
      Uri.parse('$baseUrl/absence-proofs/$id/status'),
      headers: await _headers(),
      body: jsonEncode({
        'status': status,
        if (remark != null && remark.isNotEmpty) 'admin_remark': remark,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to review proof')
            : 'Failed to review proof',
      );
    return body is Map ? Map<String, dynamic>.from(body) : <String, dynamic>{};
  }

  static Future<Map<String, dynamic>> applyAdvance(
    String amount,
    String reason, {
    String type = 'advance',
  }) async {
    final res = await _post(
      Uri.parse(
        type == 'loan' ? '$baseUrl/loans/apply' : '$baseUrl/advances/apply',
      ),
      headers: await _headers(),
      body: jsonEncode({'amount': amount, 'reason': reason, 'type': type}),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 201)
      throw Exception(body['message'] ?? 'Failed to apply $type');
    return body;
  }

  static Future<List<dynamic>> getMyLoans() async {
    final res = await _get(
      Uri.parse('$baseUrl/loans/my'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch loans')
            : 'Failed to fetch loans',
      );
    if (body is List) return body;
    return body['loans'] ?? [];
  }

  // ---- Admin: attendance codes ----
  static Future<List<dynamic>> getImpersonationCodes() async {
    final res = await _get(
      Uri.parse('$baseUrl/impersonation-codes'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch codes')
            : 'Failed to fetch codes',
      );
    return (body is Map ? body['codes'] : null) ?? [];
  }

  // ---- Admin: all workers attendance ----
  static Future<List<dynamic>> getAllAttendance() async {
    final res = await _get(
      Uri.parse('$baseUrl/attendance/all'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch attendance')
            : 'Failed to fetch attendance',
      );
    if (body is List) return body;
    return body['records'] ?? [];
  }

  // ---- Admin: workers list ----
  static Future<List<dynamic>> getAllWorkers() async {
    final res = await _get(
      Uri.parse('$baseUrl/workers'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch workers')
            : 'Failed to fetch workers',
      );
    if (body is List) return body;
    return body['workers'] ?? [];
  }

  // Selfie + geo-tagged punch for another employee (used from Help sheet).
  static Future<Map<String, dynamic>> hrSelfiePunch({
    required String workerId,
    required String type,
    required String selfieBase64,
    required String mimeType,
    required double latitude,
    required double longitude,
  }) async {
    final res = await _post(
      Uri.parse('$baseUrl/attendance/hr-selfie-punch'),
      headers: await _headers(),
      body: jsonEncode({
        'worker_id': workerId,
        'type': type,
        'selfie_base64': selfieBase64,
        'mime_type': mimeType,
        'latitude': latitude,
        'longitude': longitude,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw Exception(
        body is Map ? (body['message'] ?? 'Punch failed') : 'Punch failed',
      );
    }
    return body;
  }

  // Worker-safe: workers list (scope=all) and today's attendance for everyone.
  // Available to any authenticated worker — used by the Help sheet.
  static Future<List<dynamic>> getWorkersScopedAll() async {
    final res = await _get(
      Uri.parse('$baseUrl/workers?scope=all'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch workers')
            : 'Failed to fetch workers',
      );
    if (body is List) return body;
    return body['workers'] ?? [];
  }

  static Future<List<dynamic>> getTodayAllAttendance() async {
    final res = await _get(
      Uri.parse('$baseUrl/attendance/today-all'),
      headers: await _headers(),
    );
    final body = res.body.isEmpty ? null : jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to load today status')
            : 'Failed to load today status',
      );
    return body is List ? body : <dynamic>[];
  }

  // ---- Admin: worker monthly attendance ----
  static Future<List<dynamic>> getWorkerMonthlyAttendance(
    String workerId,
    String month,
  ) async {
    final res = await _get(
      Uri.parse('$baseUrl/attendance/worker/$workerId?month=$month'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch worker attendance')
            : 'Failed to fetch worker attendance',
      );
    if (body is List) return body;
    return body['records'] ?? [];
  }

  // ---- Admin: create attendance record ----
  static Future<Map<String, dynamic>> createAttendance(
    Map<String, dynamic> payload,
  ) async {
    final res = await _post(
      Uri.parse('$baseUrl/attendance'),
      headers: await _headers(),
      body: jsonEncode(payload),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to add attendance')
            : 'Failed to add attendance',
      );
    }
    return (body is Map ? (body['attendance'] ?? body) : body)
        as Map<String, dynamic>;
  }

  // ---- Admin: update attendance record ----
  static Future<Map<String, dynamic>> updateAttendance(
    String id,
    Map<String, dynamic> payload,
  ) async {
    final res = await _put(
      Uri.parse('$baseUrl/attendance/$id'),
      headers: await _headers(),
      body: jsonEncode(payload),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) {
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to update attendance')
            : 'Failed to update attendance',
      );
    }
    return (body is Map ? (body['attendance'] ?? body) : body)
        as Map<String, dynamic>;
  }

  // ---- Admin: delete attendance record ----
  static Future<Map<String, dynamic>> deleteAttendance(String id) async {
    final res = await _delete(
      Uri.parse('$baseUrl/attendance/$id'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) {
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to delete attendance')
            : 'Failed to delete attendance',
      );
    }
    return (body is Map ? (body['attendance'] ?? body) : body)
        as Map<String, dynamic>;
  }

  // ---- Admin: all leave requests ----
  static Future<List<dynamic>> getAllLeaves() async {
    final res = await _get(
      Uri.parse('$baseUrl/leaves'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch leaves')
            : 'Failed to fetch leaves',
      );
    if (body is List) return body;
    return body['leaves'] ?? [];
  }

  // ---- Admin: pending leave requests ----
  static Future<List<dynamic>> getPendingLeaves() async {
    final res = await _get(
      Uri.parse('$baseUrl/leaves/pending'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch pending leaves')
            : 'Failed to fetch pending leaves',
      );
    if (body is List) return body;
    return body['leaves'] ?? [];
  }

  static Future<Map<String, dynamic>> decideLeave(
    String id,
    String status, {
    String? remark,
  }) async {
    final res = await _put(
      Uri.parse('$baseUrl/leaves/$id/status'),
      headers: await _headers(),
      body: jsonEncode({
        'status': status,
        if (remark != null) 'admin_remark': remark,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to update leave')
            : 'Failed to update leave',
      );
    return body is Map ? Map<String, dynamic>.from(body) : {};
  }

  // ---- Admin: pending advance requests ----
  static Future<List<dynamic>> getPendingLoans() async {
    final res = await _get(
      Uri.parse('$baseUrl/loans/pending'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to fetch pending advances')
            : 'Failed to fetch pending advances',
      );
    if (body is List) return body;
    return body['loans'] ?? [];
  }

  static Future<Map<String, dynamic>> decideLoan(
    String id,
    String status, {
    double? monthlyDeduction,
    String? remark,
  }) async {
    final res = await _put(
      Uri.parse('$baseUrl/loans/$id/decide'),
      headers: await _headers(),
      body: jsonEncode({
        'status': status,
        if (monthlyDeduction != null) 'monthly_deduction': monthlyDeduction,
        if (remark != null) 'hr_remark': remark,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(
        body is Map
            ? (body['message'] ?? 'Failed to update advance')
            : 'Failed to update advance',
      );
    return body is Map ? Map<String, dynamic>.from(body) : {};
  }

  static Future<Map<String, dynamic>?> getCachedProfile() async {
    final prefs = await _prefsInstance;
    final data = prefs.getString('cache_profile');
    if (data != null) return jsonDecode(data);
    return null;
  }

  static Future<void> _cacheProfile(Map<String, dynamic> data) async {
    final prefs = await _prefsInstance;
    await prefs.setString('cache_profile', jsonEncode(data));
  }

  static Future<Map<String, dynamic>> getMyProfile() async {
    final res = await _get(
      Uri.parse('$baseUrl/workers/me'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to get profile');
    await _cacheProfile(body);
    return body;
  }

  static Future<Map<String, dynamic>> updateMyProfile(
    Map<String, dynamic> updates,
  ) async {
    final res = await _put(
      Uri.parse('$baseUrl/workers/me'),
      headers: await _headers(),
      body: jsonEncode(updates),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to update profile');
    return body;
  }

  static Future<Map<String, dynamic>> submitProfileUpdateRequest(
    Map<String, dynamic> changes,
  ) async {
    final res = await _post(
      Uri.parse('$baseUrl/profile-update-requests'),
      headers: await _headers(),
      body: jsonEncode({'changes': changes}),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 201)
      throw Exception(body['message'] ?? 'Failed to submit request');
    return body;
  }

  static Future<List<dynamic>> getMyProfileUpdateRequests() async {
    final res = await _get(
      Uri.parse('$baseUrl/profile-update-requests/my'),
      headers: await _headers(),
    );
    if (res.statusCode != 200) throw Exception('Failed to get requests');
    return jsonDecode(res.body);
  }

  static Future<Map<String, dynamic>> updateMyEducation(
    List<Map<String, dynamic>> education,
  ) async {
    final res = await _put(
      Uri.parse('$baseUrl/workers/me/education'),
      headers: await _headers(),
      body: jsonEncode({'education': education}),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to update education');
    return body;
  }

  static Future<List<dynamic>> getMyLeaves() async {
    final res = await _get(
      Uri.parse('$baseUrl/leaves/my'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get leaves');
    return body is List ? body : [];
  }

  static Future<void> registerFcmToken(String workerId, String token) async {
    final res = await _post(
      Uri.parse('$baseUrl/notifications/register-token'),
      headers: await _headers(),
      body: jsonEncode({
        'worker_id': workerId,
        'token': token,
        'device_type': 'flutter',
      }),
    );
    if (res.statusCode != 200) {
      final body = jsonDecode(res.body);
      throw Exception(body['message'] ?? 'Failed to register FCM token');
    }
  }

  static Future<List<dynamic>?> getCachedNotifications(String workerId) async {
    final prefs = await _prefsInstance;
    final data = prefs.getString('cache_notifications_$workerId');
    if (data != null) {
      final deleted =
          (prefs.getStringList('deleted_notifications_$workerId') ?? [])
              .toSet();
      final decoded = jsonDecode(data);
      if (decoded is List) {
        return decoded
            .where(
              (n) => !deleted.contains(n is Map ? n['id']?.toString() : null),
            )
            .toList();
      }
    }
    return null;
  }

  static Future<List<dynamic>> getNotifications(String workerId) async {
    final res = await _get(
      Uri.parse('$baseUrl/notifications/$workerId'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get notifications');
    final prefs = await _prefsInstance;
    final deleted =
        (prefs.getStringList('deleted_notifications_$workerId') ?? []).toSet();
    final list = (body is List ? body : [])
        .where((n) => !deleted.contains(n is Map ? n['id']?.toString() : null))
        .toList();
    await prefs.setString('cache_notifications_$workerId', jsonEncode(list));
    return list;
  }

  // Deleting a notification is remembered locally (a tombstone) so a deleted
  // item never reappears from cache or a stale server response, even if the
  // device is offline when it is removed.
  static Future<void> deleteNotification(String id, {String? workerId}) async {
    final prefs = await _prefsInstance;
    if (workerId != null && workerId.isNotEmpty) {
      final cacheKey = 'cache_notifications_$workerId';
      final raw = prefs.getString(cacheKey);
      if (raw != null) {
        try {
          final cached = jsonDecode(raw);
          if (cached is List) {
            await prefs.setString(
              cacheKey,
              jsonEncode(
                cached
                    .where((n) => !(n is Map && n['id']?.toString() == id))
                    .toList(),
              ),
            );
          }
        } catch (_) {}
      }
      final tombKey = 'deleted_notifications_$workerId';
      final tombstones = prefs.getStringList(tombKey) ?? [];
      if (!tombstones.contains(id)) {
        tombstones.add(id);
        if (tombstones.length > 300) {
          tombstones.removeRange(0, tombstones.length - 300);
        }
        await prefs.setStringList(tombKey, tombstones);
      }
    }
    final res = await _delete(
      Uri.parse('$baseUrl/notifications/$id'),
      headers: await _headers(),
    );
    if (res.statusCode != 200) {
      final body = jsonDecode(res.body);
      throw Exception(body['message'] ?? 'Failed to delete notification');
    }
  }

  // Locally dismissed unauthorized-absence alerts, keyed by worker + date, so
  // a deleted alert does not return on the next refresh.
  static Future<Set<String>> getDismissedAbsenceDates(String workerId) async {
    final prefs = await _prefsInstance;
    return (prefs.getStringList('dismissed_absence_dates_$workerId') ?? [])
        .toSet();
  }

  static Future<void> dismissAbsenceDate(String workerId, String date) async {
    if (workerId.isEmpty || date.isEmpty) return;
    final prefs = await _prefsInstance;
    final key = 'dismissed_absence_dates_$workerId';
    final list = prefs.getStringList(key) ?? [];
    if (!list.contains(date)) {
      list.add(date);
      if (list.length > 400) list.removeRange(0, list.length - 400);
      await prefs.setStringList(key, list);
    }
  }

  static Future<Set<String>> getReadAbsenceDates(String workerId) async {
    final prefs = await _prefsInstance;
    return (prefs.getStringList('read_absence_dates_$workerId') ?? []).toSet();
  }

  static Future<void> markAbsenceRead(String workerId, String date) async {
    if (workerId.isEmpty || date.isEmpty) return;
    final prefs = await _prefsInstance;
    final key = 'read_absence_dates_$workerId';
    final list = prefs.getStringList(key) ?? [];
    if (!list.contains(date)) {
      list.add(date);
      if (list.length > 400) list.removeRange(0, list.length - 400);
      await prefs.setStringList(key, list);
    }
  }

  static Future<void> markNotificationRead(String id) async {
    final res = await _put(
      Uri.parse('$baseUrl/notifications/$id/read'),
      headers: await _headers(),
    );
    if (res.statusCode != 200) {
      final body = jsonDecode(res.body);
      throw Exception(body['message'] ?? 'Failed to mark as read');
    }
  }

  static Future<int> getCachedUnreadCount(String workerId) async {
    final prefs = await _prefsInstance;
    return prefs.getInt('cache_unread_$workerId') ?? 0;
  }

  static Future<int> getUnreadNotificationCount(String workerId) async {
    final res = await _get(
      Uri.parse('$baseUrl/notifications/$workerId/unread-count'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get unread count');
    final count = (body['count'] ?? 0) as int;
    final prefs = await _prefsInstance;
    await prefs.setInt('cache_unread_$workerId', count);
    return count;
  }

  static Future<void> sendTestNotification(String workerId) async {
    final res = await _post(
      Uri.parse('$baseUrl/notifications/test-send'),
      headers: await _headers(),
      body: jsonEncode({'worker_id': workerId}),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to send test notification');
  }

  // ---- Onboarding API ----

  static Future<Map<String, dynamic>> checkOnboardingStatus() async {
    final res = await _get(
      Uri.parse('$baseUrl/onboarding/status'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception('Failed to check onboarding status');
    return body;
  }

  static Future<List<dynamic>> getOnboardingPolicies() async {
    final res = await _get(
      Uri.parse('$baseUrl/onboarding/policies'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get policies');
    return body is List ? body : [];
  }

  static Future<Map<String, dynamic>> uploadPhoto(
    String base64Photo,
    String mimeType,
  ) async {
    final res = await _post(
      Uri.parse('$baseUrl/onboarding/upload-photo'),
      headers: await _headers(),
      body: jsonEncode({'photo_base64': base64Photo, 'mime_type': mimeType}),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to upload photo');
    return body;
  }

  static Future<Map<String, dynamic>> uploadDocument(
    String documentType,
    String fileBase64,
    String mimeType,
  ) async {
    final res = await _post(
      Uri.parse('$baseUrl/onboarding/upload-document'),
      headers: await _headers(),
      body: jsonEncode({
        'document_type': documentType,
        'file_base64': fileBase64,
        'mime_type': mimeType,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to upload document');
    return body;
  }

  static Future<Map<String, dynamic>> submitOnboarding({
    required Map<String, dynamic> personalDetails,
    required List<Map<String, dynamic>> education,
    required List<Map<String, dynamic>> family,
    required List<Map<String, dynamic>> references,
    List<Map<String, dynamic>> previousOrganizations = const [],
  }) async {
    final res = await _post(
      Uri.parse('$baseUrl/onboarding/submit'),
      headers: await _headers(),
      body: jsonEncode({
        'personal_details': personalDetails,
        'education': education,
        'family': family,
        'references': references,
        'previous_organizations': previousOrganizations,
      }),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200)
      throw Exception(body['message'] ?? 'Failed to submit onboarding');
    return body;
  }

  static Future<Map<String, dynamic>> getPrintProfile() async {
    final res = await _get(
      Uri.parse('$baseUrl/onboarding/print-profile'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get print profile');
    return body;
  }

  // ---- Salary / Expense Breakdown API ----

  static Future<Map<String, dynamic>?> getMySalaryBreakdown({
    int? year,
    int? month,
  }) async {
    try {
      var path = '$baseUrl/salary/my-breakdown';
      if (year != null && month != null) path += '?year=$year&month=$month';
      final res = await _get(Uri.parse(path), headers: await _headers());
      if (res.statusCode != 200) return null;
      final body = jsonDecode(res.body);
      return body;
    } catch (_) {
      return null;
    }
  }

  // ---- Calendar API ----

  static Future<Map<String, dynamic>> getCalendar({
    int? year,
    int? month,
  }) async {
    final now = DateTime.now();
    final y = year ?? now.year;
    final m = month ?? now.month;
    final res = await _get(
      Uri.parse('$baseUrl/calendar?year=$y&month=$m'),
      headers: await _headers(),
    );
    final body = jsonDecode(res.body);
    if (res.statusCode != 200) throw Exception('Failed to get calendar data');
    return body;
  }
}
