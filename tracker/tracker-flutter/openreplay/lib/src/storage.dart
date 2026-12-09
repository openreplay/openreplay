import 'dart:math';

import 'native.dart';

/// Port of ORUserDefaults.swift.
///
/// The user UUID lives in plain preferences; the session token is a credential
/// and lives in the platform secure store (Keychain on iOS, Keystore-encrypted
/// on Android), mirroring ORKeychain.swift.
class ORUserDefaults {
  ORUserDefaults._();
  static final ORUserDefaults shared = ORUserDefaults._();

  static const _userUuidKey = 'userUUID';
  static const _lastTokenKey = 'lastToken';

  static final Random _random = Random.secure();

  /// Memoised as a future so overlapping first calls share one lookup rather
  /// than each minting a UUID.
  Future<String>? _uuid;

  /// Reads the stored UUID, minting and persisting one on first run.
  Future<String> userUUID() => _uuid ??= _loadUserUUID();

  Future<String> _loadUserUUID() async {
    final stored = await ORNative.shared.prefsGet(_userUuidKey);
    if (stored != null && stored.isNotEmpty) return stored;

    final fresh = randomUuidV4();
    await ORNative.shared.prefsSet(_userUuidKey, fresh);
    return fresh;
  }

  /// A new UUID for the sessions that follow; the running one keeps its own.
  Future<void> resetUserUUID() async {
    final fresh = randomUuidV4();
    _uuid = Future.value(fresh);
    await ORNative.shared.prefsSet(_userUuidKey, fresh);
  }

  Future<String?> lastToken() => ORNative.shared.secureGet(_lastTokenKey);

  Future<void> setLastToken(String? token) =>
      ORNative.shared.secureSet(_lastTokenKey, token);

  /// A v4 UUID from `Random.secure()`, so the package needs no `uuid` package.
  /// Upper-cased to match `UUID().uuidString` on iOS.
  static String randomUuidV4() {
    final b = List<int>.generate(16, (_) => _random.nextInt(256));
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant 1
    String hex(int start, int end) => b
        .sublist(start, end)
        .map((x) => x.toRadixString(16).padLeft(2, '0'))
        .join();
    return '${hex(0, 4)}-${hex(4, 6)}-${hex(6, 8)}-${hex(8, 10)}-${hex(10, 16)}'
        .toUpperCase();
  }
}
