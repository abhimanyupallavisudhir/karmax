// tavya-finder.node: what the Electron app does that only a Mac framework can (desktop/src/plugins/finder.cjs).
// File Provider domains (one per project shown in Finder) must be added by the app that contains the
// extension, so this runs inside the app's main process; and the domain's sign-in goes into the
// keychain group the extension reads (the app group, data-protection keychain).
//
//   domains() → Promise<[{id, name}]>     add(id, name) → Promise     signal(id) → Promise    folder(id) → Promise<path>
//   remove(id) → Promise<path|undefined>   removeAll() → Promise<[path]>
//     (a removed domain's files not yet uploaded are kept, by the system, in the folder each path names)
//   keychainSet(id, json) → true           keychainGet(id) → json|null keychainDelete(id) → true
//   stateDirectory(id) → path|null         available() → {ok, reason?}
//
// Plain N-API (ABI-stable: built once with any Node's headers, loaded by Electron). Completion handlers
// arrive on other threads; each call waits for its own in a libuv worker (napi async work).

#import <FileProvider/FileProvider.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <node_api.h>
#include <string>
#include <vector>

static NSString *const kGroup = @"group.io.tavya.sync";
static NSString *const kService = @"io.tavya.finder";

static std::string ArgString(napi_env env, napi_value value) {
  size_t length = 0;
  napi_get_value_string_utf8(env, value, nullptr, 0, &length);
  std::string out(length, '\0');
  napi_get_value_string_utf8(env, value, &out[0], length + 1, &length);
  return out;
}

static NSString *NS(const std::string &s) { return [NSString stringWithUTF8String:s.c_str()]; }

static napi_value String(napi_env env, NSString *s) {
  napi_value out;
  napi_create_string_utf8(env, s ? s.UTF8String : "", NAPI_AUTO_LENGTH, &out);
  return out;
}

static std::vector<napi_value> Args(napi_env env, napi_callback_info info, size_t count) {
  std::vector<napi_value> args(count);
  size_t got = count;
  napi_get_cb_info(env, info, &got, args.data(), nullptr, nullptr);
  return args;
}

// ── async calls into File Provider ───────────────────────────────────────

struct Call {
  napi_async_work work;
  napi_deferred deferred;
  std::string op, key, name;
  NSError *error = nil;
  NSArray<NSDictionary *> *domains = nil;
  NSString *path = nil;
  NSArray<NSString *> *paths = nil;
};

static NSFileProviderDomain *Domain(const std::string &key, const std::string &name) {
  return [[NSFileProviderDomain alloc] initWithIdentifier:NS(key) displayName:NS(name.empty() ? key : name)];
}

/// The domain the system has for `key`, if any.
static NSFileProviderDomain *Existing(const std::string &key) {
  __block NSFileProviderDomain *found = nil;
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  [NSFileProviderManager getDomainsWithCompletionHandler:^(NSArray<NSFileProviderDomain *> *domains, NSError *) {
    for (NSFileProviderDomain *domain in domains)
      if ([domain.identifier isEqualToString:NS(key)]) found = domain;
    dispatch_semaphore_signal(done);
  }];
  dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
  return found;
}

/// Removes a domain, keeping what it holds that tavya doesn't have yet (edits not uploaded): the system moves those
/// files to a folder it names, never deleting them. Returns that folder's path (nil when nothing needed keeping).
static NSString *RemoveKeepingEdits(NSFileProviderDomain *domain, NSError **failure) {
  __block NSString *kept = nil;
  __block NSError *error = nil;
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  [NSFileProviderManager removeDomain:domain mode:NSFileProviderDomainRemovalModePreserveDirtyUserData
                    completionHandler:^(NSURL *preserved, NSError *removing) { kept = preserved.path; error = removing; dispatch_semaphore_signal(done); }];
  dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
  if (failure) *failure = error;
  return kept;
}

static void Execute(napi_env, void *data) {
  Call *call = static_cast<Call *>(data);
  @autoreleasepool {
    __block NSError *failure = nil;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    void (^finish)(NSError *) = ^(NSError *error) { failure = error; dispatch_semaphore_signal(done); };
    if (call->op == "domains") {
      __block NSMutableArray *list = [NSMutableArray array];
      [NSFileProviderManager getDomainsWithCompletionHandler:^(NSArray<NSFileProviderDomain *> *domains, NSError *error) {
        for (NSFileProviderDomain *domain in domains) [list addObject:@{@"id": domain.identifier, @"name": domain.displayName}];
        finish(error);
      }];
      dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
      call->domains = list;
    } else if (call->op == "add") {
      [NSFileProviderManager addDomain:Domain(call->key, call->name) completionHandler:finish];
      dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
    } else if (call->op == "remove") {
      NSFileProviderDomain *domain = Existing(call->key);
      NSError *error = nil;
      if (domain) call->path = RemoveKeepingEdits(domain, &error);
      failure = error;
    } else if (call->op == "removeAll") {
      // One by one (removeAllDomains has no mode that keeps edits).
      __block NSArray<NSFileProviderDomain *> *all = @[];
      [NSFileProviderManager getDomainsWithCompletionHandler:^(NSArray<NSFileProviderDomain *> *domains, NSError *error) {
        all = domains ?: @[];
        finish(error);
      }];
      dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
      NSMutableArray<NSString *> *kept = [NSMutableArray array];
      for (NSFileProviderDomain *domain in all) {
        NSError *error = nil;
        NSString *path = RemoveKeepingEdits(domain, &error);
        if (path) [kept addObject:path];
        if (error && !failure) failure = error;
      }
      call->paths = kept;
    } else if (call->op == "signal" || call->op == "folder") {
      NSFileProviderDomain *domain = Existing(call->key);
      NSFileProviderManager *manager = domain ? [NSFileProviderManager managerForDomain:domain] : nil;
      if (!manager) {
        failure = [NSError errorWithDomain:NSFileProviderErrorDomain code:NSFileProviderErrorNoSuchItem
                                  userInfo:@{NSLocalizedDescriptionKey: @"Not in Finder."}];
      } else if (call->op == "signal") {
        [manager signalEnumeratorForContainerItemIdentifier:NSFileProviderWorkingSetContainerItemIdentifier completionHandler:finish];
        dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
      } else {
        __block NSString *path = nil;
        [manager getUserVisibleURLForItemIdentifier:NSFileProviderRootContainerItemIdentifier
                                  completionHandler:^(NSURL *url, NSError *error) { path = url.path; finish(error); }];
        dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
        call->path = path;
      }
    }
    call->error = failure;
  }
}

static void Complete(napi_env env, napi_status, void *data) {
  Call *call = static_cast<Call *>(data);
  if (call->error) {
    napi_value error, message, code;
    napi_create_string_utf8(env, call->error.localizedDescription.UTF8String, NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, nullptr, message, &error);
    napi_create_int64(env, call->error.code, &code);
    napi_set_named_property(env, error, "code", code);
    napi_set_named_property(env, error, "domain", String(env, call->error.domain));
    napi_reject_deferred(env, call->deferred, error);
  } else if (call->domains) {
    napi_value list;
    napi_create_array_with_length(env, call->domains.count, &list);
    uint32_t at = 0;
    for (NSDictionary *domain in call->domains) {
      napi_value entry;
      napi_create_object(env, &entry);
      napi_set_named_property(env, entry, "id", String(env, domain[@"id"]));
      napi_set_named_property(env, entry, "name", String(env, domain[@"name"]));
      napi_set_element(env, list, at++, entry);
    }
    napi_resolve_deferred(env, call->deferred, list);
  } else if (call->paths) {
    napi_value list;
    napi_create_array_with_length(env, call->paths.count, &list);
    uint32_t at = 0;
    for (NSString *path in call->paths) napi_set_element(env, list, at++, String(env, path));
    napi_resolve_deferred(env, call->deferred, list);
  } else if (call->path) {
    napi_resolve_deferred(env, call->deferred, String(env, call->path));
  } else {
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    napi_resolve_deferred(env, call->deferred, undefined);
  }
  napi_delete_async_work(env, call->work);
  delete call;
}

static napi_value Start(napi_env env, const std::string &op, const std::string &key = "", const std::string &name = "") {
  Call *call = new Call();
  call->op = op; call->key = key; call->name = name;
  napi_value promise, label;
  napi_create_promise(env, &call->deferred, &promise);
  napi_create_string_utf8(env, ("tavya-finder:" + op).c_str(), NAPI_AUTO_LENGTH, &label);
  napi_create_async_work(env, nullptr, label, Execute, Complete, call, &call->work);
  napi_queue_async_work(env, call->work);
  return promise;
}

static napi_value Domains(napi_env env, napi_callback_info) { return Start(env, "domains"); }
static napi_value Add(napi_env env, napi_callback_info info) { auto a = Args(env, info, 2); return Start(env, "add", ArgString(env, a[0]), ArgString(env, a[1])); }
static napi_value Remove(napi_env env, napi_callback_info info) { auto a = Args(env, info, 1); return Start(env, "remove", ArgString(env, a[0])); }
static napi_value RemoveAll(napi_env env, napi_callback_info) { return Start(env, "removeAll"); }
static napi_value Signal(napi_env env, napi_callback_info info) { auto a = Args(env, info, 1); return Start(env, "signal", ArgString(env, a[0])); }
static napi_value Folder(napi_env env, napi_callback_info info) { auto a = Args(env, info, 1); return Start(env, "folder", ArgString(env, a[0])); }

// ── the shared keychain ──────────────────────────────────────────────────

static NSMutableDictionary *Query(const std::string &key) {
  return [@{(id)kSecClass: (id)kSecClassGenericPassword, (id)kSecAttrService: kService, (id)kSecAttrAccount: NS(key),
            (id)kSecAttrAccessGroup: kGroup, (id)kSecUseDataProtectionKeychain: @YES} mutableCopy];
}

static napi_value Throw(napi_env env, OSStatus status) {
  NSString *message = CFBridgingRelease(SecCopyErrorMessageString(status, nullptr)) ?: @"Keychain error";
  napi_throw_error(env, std::to_string((int)status).c_str(), message.UTF8String);
  return nullptr;
}

static napi_value KeychainSet(napi_env env, napi_callback_info info) {
  auto a = Args(env, info, 2);
  std::string key = ArgString(env, a[0]), json = ArgString(env, a[1]);
  NSData *data = [NS(json) dataUsingEncoding:NSUTF8StringEncoding];
  NSMutableDictionary *query = Query(key);
  OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)@{(id)kSecValueData: data});
  if (status == errSecItemNotFound) {
    query[(id)kSecValueData] = data;
    // Readable after the Mac's first unlock (the extension runs while the screen is locked).
    query[(id)kSecAttrAccessible] = (id)kSecAttrAccessibleAfterFirstUnlock;
    query[(id)kSecAttrLabel] = @"tavya in Finder";
    status = SecItemAdd((__bridge CFDictionaryRef)query, nullptr);
  }
  if (status != errSecSuccess) return Throw(env, status);
  napi_value yes;
  napi_get_boolean(env, true, &yes);
  return yes;
}

static napi_value KeychainGet(napi_env env, napi_callback_info info) {
  auto a = Args(env, info, 1);
  NSMutableDictionary *query = Query(ArgString(env, a[0]));
  query[(id)kSecReturnData] = @YES;
  query[(id)kSecMatchLimit] = (id)kSecMatchLimitOne;
  CFTypeRef result = nullptr;
  OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
  napi_value out;
  if (status == errSecItemNotFound) { napi_get_null(env, &out); return out; }
  if (status != errSecSuccess) return Throw(env, status);
  NSData *data = CFBridgingRelease(result);
  return String(env, [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]);
}

static napi_value KeychainDelete(napi_env env, napi_callback_info info) {
  auto a = Args(env, info, 1);
  OSStatus status = SecItemDelete((__bridge CFDictionaryRef)Query(ArgString(env, a[0])));
  if (status != errSecSuccess && status != errSecItemNotFound) return Throw(env, status);
  napi_value yes;
  napi_get_boolean(env, true, &yes);
  return yes;
}

/// The engine's state for a domain, in the app group's container (deleted with the domain).
static napi_value StateDirectory(napi_env env, napi_callback_info info) {
  auto a = Args(env, info, 1);
  NSURL *base = [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:kGroup];
  napi_value out;
  if (!base) { napi_get_null(env, &out); return out; }
  NSString *key = NS(ArgString(env, a[0]));
  NSMutableString *safe = [NSMutableString string];
  for (NSUInteger i = 0; i < key.length; i++) {
    unichar c = [key characterAtIndex:i];
    BOOL ok = [[NSCharacterSet alphanumericCharacterSet] characterIsMember:c] || c == '_' || c == '-';
    [safe appendFormat:@"%C", ok ? c : (unichar)'_'];
  }
  return String(env, [[base URLByAppendingPathComponent:@"sync"] URLByAppendingPathComponent:safe].path);
}

/// Whether Finder sync can work here: macOS 13+, the extension inside this app, and the keychain group usable
/// (a build signed without its provisioning profiles can't use it: then the console offers nothing).
static napi_value Available(napi_env env, napi_callback_info) {
  napi_value out, ok;
  napi_create_object(env, &out);
  NSString *reason = nil;
  if (@available(macOS 13.0, *)) {
    NSString *plugins = [NSBundle mainBundle].builtInPlugInsPath;
    if (![[NSFileManager defaultManager] fileExistsAtPath:[plugins stringByAppendingPathComponent:@"TavyaFinder.appex"]]) {
      reason = @"This build of the app has no Finder extension.";
    } else {
      NSMutableDictionary *probe = Query("probe");
      probe[(id)kSecReturnData] = @YES;
      OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)probe, nullptr);
      if (status == errSecMissingEntitlement) reason = @"This build of the app isn't signed for Finder.";
    }
  } else {
    reason = @"Finder sync needs macOS 13 or later.";
  }
  napi_get_boolean(env, reason == nil, &ok);
  napi_set_named_property(env, out, "ok", ok);
  if (reason) napi_set_named_property(env, out, "reason", String(env, reason));
  return out;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    {"domains", nullptr, Domains, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"add", nullptr, Add, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"remove", nullptr, Remove, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeAll", nullptr, RemoveAll, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"signal", nullptr, Signal, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"folder", nullptr, Folder, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"keychainSet", nullptr, KeychainSet, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"keychainGet", nullptr, KeychainGet, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"keychainDelete", nullptr, KeychainDelete, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stateDirectory", nullptr, StateDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"available", nullptr, Available, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
