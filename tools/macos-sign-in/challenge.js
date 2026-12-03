// Google Home Sign-in - JavaScriptCore compatibility bridge
// Part of homebridge-nest-accfactory
//
// Adapts runtime reflection and the enrollment ABI inside one disposable context.
//
// Responsibilities:
// - Resolve class, method and image records through the native metadata boundary
// - Model supported objects, selectors and byte operations in guest-owned storage
// - Bound allocations, bridge operations and primitive challenge results
// - Keep native callbacks private while evaluating setup and challenge scripts
//
// Swift owns the context deadline and process memory guard. Native invocation,
// filesystem, process and network interfaces are not exposed to guest scripts.
// Code version 2026.12.02

// Index the native system catalog lazily. No extracted binary database is loaded.
class RuntimeDatabase {
  constructor() {
    this.reflect = globalThis.nativeReflection;
    delete globalThis.nativeReflection;
    const tables = this.query({ op: 'tables' });
    this.records = {
      classes: tables.classes.map((text) => ({ text })),
      images: tables.images.map((text) => ({ text })),
    };
    this.images = new Map(this.records.images.map((image) => [image.text, image]));
    this.classes = { size: tables.classes.length };
    this.cache = new Map();
  }

  // The native boundary returns system metadata only, never arbitrary object values or pointers.
  query(request) {
    return JSON.parse(this.reflect(JSON.stringify(request)));
  }

  // Validate indexed enumeration before resolving a class or image record.
  record(name, index) {
    if (!Object.hasOwn(this.records, name) || !Number.isInteger(index) || index < 0 || index >= this.records[name].length) {
      throw new Error('Invalid runtime index');
    }
    return this.records[name][index];
  }

  // Compatibility object tags coexist with the classes found in the current runtime.
  isClass(name) {
    return (
      ['IGDJavaScriptEnv', 'IGDWrappedClass', 'IGDContainer', 'NSConcreteValue', 'NSConcreteMutableData', 'NSBlock'].includes(name) ||
      this.classRecord(name) !== undefined
    );
  }

  // Cache bounded native records only when the challenge first asks for that class.
  classRecord(name) {
    if (typeof name !== 'string' || name.length > 512) {
      return undefined;
    }
    if (!this.cache.has(name)) {
      this.cache.set(name, this.query({ op: 'class', name }));
    }
    return this.cache.get(name) ?? undefined;
  }

  // Return the owning system image without exposing a process address.
  classImage(name) {
    return this.classRecord(name)?.image ?? undefined;
  }

  // Preserve native table order and retain the declaring class with every method.
  method(name, index) {
    const method = this.classRecord(name)?.methods[index];
    if (!Number.isInteger(index) || index < 0 || method === undefined) {
      throw new Error('Invalid runtime method');
    }
    return { selector: method[0], encoding: method[1], image: method[2], class: name, methodIdx: index };
  }

  // Resolve a method implementation image through its validated table index.
  methodImage(name, index) {
    return this.method(name, index).image;
  }

  // Follow inheritance with cycle detection while retaining the original method owner.
  findMethod(name, selector) {
    const visited = new Set();
    for (let row = this.classRecord(name); row !== undefined; row = this.classRecord(row.superclass)) {
      if (visited.has(row.text)) {
        throw new Error('Invalid superclass chain');
      }
      visited.add(row.text);
      const index = row.methods.findIndex((method) => method[0] === selector);
      if (index >= 0) {
        return this.method(row.text, index);
      }
    }
  }

  // Enumerate only classes belonging to the snapshotted system image.
  imageClasses(image) {
    const row = this.images.get(image);
    if (row === undefined) {
      return null;
    }
    if (row.classes === undefined) {
      row.classes = this.query({ op: 'imageClasses', name: image });
    }
    return row.classes;
  }
}

// Install one simulated Objective-C environment using the private host facade.
// The facade is captured and removed from global scope before server scripts run.
// Simulated pointers are tagged JavaScript objects, never native memory addresses.
function bridge() {
  // This function runs inside the guest realm; host access stays behind __runtimeHost.
  const host = globalThis.__runtimeHost;
  delete globalThis.__runtimeHost;
  const classes = new Map();
  const nativePrototype = { [undefined]: class {} }[undefined].prototype;
  let operationCount = 0;
  let failed = false;

  // Give a guest callable the observable prototype/string shape expected by runtime probes.
  // This marks simulation functions; it does not expose a new native callback.
  function nativeFunction(fn, exportedMethod = false) {
    Object.defineProperties(fn, {
      __objC_native_function: { value: true },
      toString: { value: () => 'function () {\n    [native code]\n}' },
    });
    if (exportedMethod === true) {
      // JSExport methods have zero declared arguments, no constructor prototype
      // and an empty name. Base64 callbacks retain their separate callable ABI.
      Object.defineProperties(fn, { name: { value: '' }, length: { value: 0 } });
    } else {
      fn.prototype = nativePrototype;
    }
    return fn;
  }

  // Register guest-owned classes with the tags, constructors and hidden fields
  // inspected by runtime probes. Repeated lookups retain the same class identity.
  function registerClass(name, fields = [], methods = {}) {
    if (classes.has(name) === true) {
      return classes.get(name);
    }
    const Prototype = { [name + 'Prototype']: class {} }[name + 'Prototype'];
    const Constructor = {
      [name + 'Constructor']: class {
        prototype = new Prototype();

        // Constructor objects and their instances intentionally report different tags.
        get [Symbol.toStringTag]() {
          return name + 'Constructor';
        }
      },
    }[name + 'Constructor'];
    const constructor = new Constructor();
    class RuntimeObject {
      // Keep backing fields non-enumerable while allowing selector operations to update them.
      constructor(...values) {
        for (let index = 0; index < fields.length; index += 1) {
          Object.defineProperty(this, fields[index], { value: values[index], writable: true });
        }
        if (name === 'NSConcreteValue' && this.offset === undefined) {
          this.offset = 0;
        }
        Object.defineProperty(this, 'constructor', { value: constructor });
      }

      // Ordinary runtime objects have no JS length; NSData length is handled through its selector.
      get length() {
        return undefined;
      }

      // Match the simulated Objective-C instance name during object inspection.
      get [Symbol.toStringTag]() {
        return name;
      }
    }
    Object.defineProperty(RuntimeObject, 'name', { value: name });
    for (let [key, value] of Object.entries(methods)) {
      Object.defineProperty(RuntimeObject.prototype, key, { value });
    }
    classes.set(name, RuntimeObject);
    globalThis[name] = RuntimeObject;
    return RuntimeObject;
  }

  const WrappedClass = registerClass('IGDWrappedClass', ['wrappedClass'], {
    // Return the reflected class's simulated constructor rather than its wrapper constructor.
    c() {
      return new (registerClass(this.wrappedClass))().constructor;
    },
  });
  const Container = registerClass('IGDContainer', ['object'], {
    // Release a simulated out-parameter value without affecting other containers.
    clear() {
      this.object = undefined;
    },
  });

  // Pointer.value owns the tagged payload and offset is measured in bytes. Data
  // objects own byte storage; containers model writable Objective-C out-parameters.
  const Pointer = registerClass('NSConcreteValue', ['value', 'offset']);
  const Data = registerClass('NSData', ['buffer']);
  const MutableData = registerClass('NSConcreteMutableData', ['buffer']);
  const Block = registerClass('NSBlock', ['args', 'fn']);
  const Bundle = registerClass('NSBundle', ['id']);
  const URLObject = registerClass('NSURL', ['url']);
  const Device = registerClass('UIDevice', ['uuid']);
  const UUID = registerClass('NSUUID', ['uuid']);
  const FileManager = registerClass('NSFileManager');

  // Compute the signed 32-bit selector hash accepted alongside string selectors.
  function hashSelector(selector) {
    let hash = 5381;
    for (let index = 0; index < selector.length; index += 1) {
      hash = (hash * 33 + selector.charCodeAt(index)) | 0;
    }

    return hash;
  }

  // Dispatch supported selectors explicitly; unknown operations fail the challenge.
  const selectors = new Map();

  // Register the same operation under its string name and hashed selector value.
  function addSelector(name, operation) {
    selectors.set(name, { name, operation });
    selectors.set(hashSelector(name), { name, operation });
  }

  // Scalar/string selectors and receipt access operate only on guest values and
  // the bundled receipt. A supplied NSURL never causes a filesystem read.
  addSelector('stringValue', (target) => target.toString());
  addSelector('substringToIndex:', (target, index) => target.slice(0, index));
  addSelector('UUIDString', (target) => target.uuid);
  addSelector('intValue', (target) => Number(target));
  addSelector('dataWithContentsOfURL:', () => (host.hasReceipt === true ? new Data(host.receipt()) : undefined));
  addSelector('length', (target) => target.buffer.length);
  addSelector('bytes', (target) => new Pointer(target));
  addSelector('JSValueRef', () => new Pointer({ validOffsets: host.jsValueOffsets }));
  addSelector('invoke', (target) => {
    target.fn('invoke');
  });

  // Bundle/device identity is fixed for this enrollment attempt. The receipt path
  // is an observable simulated URL and does not identify a file on the user's Mac.
  addSelector('mainBundle', () => new Bundle(host.bundleInstanceId));
  addSelector('appStoreReceiptURL', (target) =>
    host.hasReceipt === true
      ? new URLObject('file:///private/var/mobile/Containers/Data/Application/' + target.id + '/StoreKit/receipt')
      : undefined,
  );
  addSelector(
    'gtm_dataByGzippingBytes:length:error:',
    (target, pointer, length) => new Data(host.gzip(pointer?.value?.buffer, pointer?.offset, length)),
  );
  addSelector('currentDevice', () => new Device(host.deviceId));
  addSelector('identifierForVendor', (target) => new UUID(target.uuid));
  addSelector('infoDictionary', () => JSON.parse(host.appInfo));
  addSelector('defaultManager', () => new FileManager());

  // Only the observed Foundation class query crosses this execution-state boundary.
  addSelector('isMainThread', (target) => {
    if (target instanceof WrappedClass !== true || target.wrappedClass !== 'NSThread' || typeof host.isMainThread !== 'boolean') {
      throw new Error('Unsupported thread receiver');
    }
    return host.isMainThread;
  });

  // These are simulated iOS observations, never queries of the host filesystem.
  addSelector('fileExistsAtPath:', () => false);
  addSelector('attributesOfItemAtPath:error:', (target, path) => {
    const attributes = {
      NSFileOwnerAccountID: 0,
      NSFileSystemFileNumber: 0xfffffff0005e200,
      NSFileExtensionHidden: false,
      NSFileSystemNumber: 0x32000001,
      NSFileSize: 11,
      NSFileGroupOwnerAccountID: 0,
      NSFileOwnerAccountName: 'root',
      NSFileCreationDate: {},
      NSFilePosixPermissions: 493,
      NSFileType: 'NSFileTypeSymbolicLink',
      NSFileGroupOwnerAccountName: 'wheel',
      NSFileReferenceCount: 1,
      NSFileModificationDate: {},
    };
    if (path === '/var') {
      Object.assign(attributes, {
        NSFileSystemFileNumber: 0xfffffff0005ef80,
        NSFileGroupOwnerAccountID: 80,
        NSFileGroupOwnerAccountName: 'admin',
      });
    }
    if (path === '/private') {
      Object.assign(attributes, { NSFileSize: 224, NSFileType: 'NSFileTypeDirectory', NSFileReferenceCount: 7 });
    }
    if (path === '/private/var') {
      Object.assign(attributes, {
        NSFileSystemFileNumber: 2,
        NSFileSystemNumber: 0x1000007,
        NSFileSize: 1184,
        NSFileType: 'NSFileTypeDirectory',
        NSFileReferenceCount: 36,
      });
    }

    return attributes;
  });

  // Mutable data allocation is charged to the per-attempt budget before any
  // simulated pointer can expose its backing bytes.
  addSelector('filePosixPermissions', (target) => target.NSFilePosixPermissions ?? 0);
  addSelector('dataWithCapacity:', (target, length) => {
    if (Number.isSafeInteger(length) !== true || length < 0 || length > 2 * 1024 * 1024) {
      throw new Error('Invalid data capacity');
    }

    return new MutableData(host.allocate(length));
  });
  addSelector('mutableBytes', (target) => new Pointer({ buffer: target.buffer }));
  addSelector('container', () => new Container());
  addSelector('clear', (target) => {
    target.clear();
  });
  addSelector('setObject:', (target, value) => {
    target.object = value;
  });

  // Dispatch only registered selectors, checking arity from the selector's colon count.
  // Unknown selectors mark the attempt as failed even if guest code catches the exception.
  function callMethod(target, selector, args) {
    const entry = selectors.get(selector);
    if (entry === undefined) {
      host.reportFailure('UNSUPPORTED_SELECTOR');
      throw new Error('Unsupported Objective-C selector');
    }
    if (entry.name.split(':').length - 1 !== args.length) {
      throw { message: entry.name + ': Expected ' + (entry.name.split(':').length - 1) + ' arguments, but have ' + args.length + '.' };
    }

    return entry.operation(target, ...args);
  }

  // Validate method pointer tags and retain the declaring class/index pair.
  // Lookup and enumeration must resolve inherited methods to the same record.
  function methodInfo(pointer) {
    const value = pointer?.value;
    if (value?.isMethodPtr !== true && value?.isInstanceMethod !== true) {
      return undefined;
    }
    if (typeof value.class !== 'string' || Number.isInteger(value.methodIdx) !== true || value.methodIdx < 0) {
      return undefined;
    }
    host.methodName(value.class, value.methodIdx);
    return { class: value.class, methodIdx: value.methodIdx };
  }

  // Reflection calls return runtime-backed records rather than native process pointers.
  const runtimeFunctions = {
    // A selector pointer stores a name; it never calls the operating system's selector registry.
    NSSelectorFromString(selector) {
      return new Pointer({ selector });
    },

    // Only a registered wrapper whose name exists in the runtime catalog represents a class.
    object_isClass(target) {
      return target instanceof WrappedClass === true && host.isClass(target.wrappedClass) === true;
    },

    // Preserve null for an invalid method pointer; unavailable runtime encodings fail through the host.
    method_getTypeEncoding(method) {
      const record = methodInfo(method);
      return record === undefined ? null : host.methodSignature(record.class, record.methodIdx);
    },

    // Resolve inheritance and retain the declaring class/index in the returned pointer tag.
    class_getInstanceMethod(target, selector) {
      const record = host.lookupMethod(target?.wrappedClass, selector?.value?.selector);
      return new Pointer(record === undefined ? { isInstanceMethodNull: true } : { ...record, isMethodPtr: true, isInstanceMethod: true });
    },

    // Populate the out-parameter count and expose a bounded view of the image table.
    objc_copyImageNames(count) {
      count.object = host.imageCount;
      return new Pointer({ isImageList: true, length: count.object });
    },

    // Class-list reads retain the snapshotted catalog order and reported count.
    objc_copyClassList(count) {
      count.object = host.classCount;
      return new Pointer({ isClassList: true, length: count.object });
    },

    // Unknown images fail the attempt; a known image may legitimately have an empty class list.
    objc_copyClassNamesForImage(image, count) {
      const length = host.imageClassCount(image);
      count.object = length ?? 0;
      if (length === null) {
        failed = true;
        return undefined;
      }
      return new Pointer({ isImageClassList: true, image, length });
    },

    // Enumerate this class's own methods; inherited resolution belongs to class_getInstanceMethod.
    class_copyMethodList(target, count) {
      count.object = host.methodCount(target.wrappedClass);
      return count.object === 0 ? undefined : new Pointer({ class: target.wrappedClass, isMethodList: true, length: count.object });
    },

    // Missing image metadata is a failed observation rather than a fabricated framework path.
    class_getImageName(target) {
      const image = host.classImage(target.wrappedClass);
      if (image === undefined) {
        failed = true;
      }
      return image;
    },

    // Implementation pointers retain reflected method identity for dladdr.
    method_getImplementation(method) {
      const record = methodInfo(method);
      return record === undefined ? undefined : new Pointer({ ...record, isMethodImplPtr: true });
    },

    // Write a simulated image-name pointer only for a tagged method implementation.
    dladdr(pointer, output) {
      if (pointer?.value?.isMethodImplPtr !== true || Number.isInteger(pointer.value.methodIdx) !== true) {
        return 0;
      }
      output.value = { str: host.methodImage(pointer.value.class, pointer.value.methodIdx), isStringPtr: true };
      return 1;
    },

    // Resolve the selector while retaining the method's declaring class.
    method_getName(method) {
      const record = methodInfo(method);
      return record === undefined ? undefined : new Pointer({ selector: host.methodName(record.class, record.methodIdx) });
    },

    // Read a simulated selector name; unrelated pointers have no selector name.
    sel_getName(selector) {
      return typeof selector?.value?.selector === 'string' ? selector.value.selector : undefined;
    },

    // Guest pointers own no native allocations. JavaScriptCore reclaims their objects with the realm.
    free() {},
  };

  // Interpret a supported read against tagged storage or an indexed runtime table.
  // Encodings i/I read signed/unsigned 32-bit values; <N reads N bytes.
  function readMemory(pointer, encoding) {
    // Accept only simulated pointers and supported encodings within their backing storage.
    if (
      pointer instanceof Pointer !== true ||
      typeof encoding !== 'string' ||
      Number.isSafeInteger(pointer.offset) !== true ||
      pointer.offset < 0
    ) {
      throw new Error('Non readable');
    }
    const { value, offset } = pointer;
    if (value?.buffer !== undefined) {
      if (encoding === 'i' || encoding === 'I') {
        if (offset + 4 > value.buffer.length) {
          throw new Error('Non readable');
        }
        return encoding === 'i' ? value.buffer.readInt32LE(offset) : value.buffer.readUInt32LE(offset);
      }
      if (/^<[0-9]+$/.test(encoding) === true) {
        const length = Number(encoding.slice(1));
        if (Number.isSafeInteger(length) !== true || offset + length > value.buffer.length) {
          throw new Error('Non readable');
        }
        return [...value.buffer.subarray(offset, offset + length)];
      }
    }

    // JSValueRef probes may dereference only the offsets declared in the bundled context.
    if (encoding === '^' && Array.isArray(value?.validOffsets) === true) {
      if (value.validOffsets.includes(offset) !== true) {
        throw new Error('Non readable');
      }
      return new Pointer({ validOffsets: value.validOffsets }, offset);
    }
    if (encoding.startsWith('*') === true && value?.isStringPtr === true) {
      return value.str;
    }

    // Runtime list slots are eight bytes wide; arithmetic selects a catalog record,
    // not an address in this process.
    if (offset % 8 === 0 && offset / 8 < value?.length) {
      const index = offset / 8;
      if (encoding.startsWith('^') === true && value.isMethodList === true) {
        return new Pointer({ class: value.class, isMethodPtr: true, methodIdx: index });
      }
      if (encoding.startsWith('*') === true) {
        if (value.isImageList === true) {
          return host.imageName(index);
        }
        if (value.isClassList === true) {
          return host.className(index);
        }
        if (value.isImageClassList === true) {
          return host.imageClass(value.image, index);
        }
      }
    }
    throw new Error('Non readable');
  }

  // Dispatch the environment's eight-operation ABI with receiver, argument and operation bounds.
  // `ip` is a finite protocol marker; it is never used as a native instruction address.
  //
  // Operations: 0 class lookup, 1 selector call, 2 memory read, 3 signed i32 write,
  // 4 symbol lookup, 5 runtime call, 6 pointer offset, 7 block construction.
  //
  // Argument layouts:
  // 0: className; 1: receiver, selector, ...selectorArgs; 2: pointer, encoding;
  // 3: pointer, encoding, value; 4: symbolName; 5: symbol/pointer, signature, ...callArgs;
  // 6: pointer, byteDelta; 7: blockArgs, guestCallback.
  function executeBridgeOperation(ip, operation, ...args) {
    operationCount += 1;
    if (this instanceof Environment !== true) {
      // This is the JavaScriptCore JSExport receiver error, which callers may
      // inspect and catch before issuing a valid operation on the same object.
      throw new TypeError('self type check failed for Objective-C instance method');
    }
    if (Number.isFinite(ip) !== true || Number.isInteger(operation) !== true || operation < 0 || operation > 7) {
      throw new Error('Invalid bridge operation');
    }
    if (operationCount > 250000) {
      throw new Error('Bridge operation limit exceeded');
    }
    if (args.length < [1, 2, 2, 3, 1, 2, 2, 2][operation]) {
      throw new Error('Missing bridge arguments');
    }
    const [target, parameter, value] = args;
    switch (operation) {
      case 0:
        if (host.isClass(target) !== true) {
          host.reportFailure('UNSUPPORTED_CLASS');
          return undefined;
        }
        return new WrappedClass(target);
      case 1:
        return callMethod(target, parameter, args.slice(2));
      case 2:
        try {
          return readMemory(target, parameter);
        } catch {
          host.reportFailure('UNSUPPORTED_MEMORY_READ');
          throw new Error('Non readable');
        }
      case 3: {
        // The ABI passes value before byte offset; permit only a bounded signed i32 write.
        if (
          target instanceof Pointer !== true ||
          parameter !== 'i' ||
          target.value?.buffer === undefined ||
          Number.isSafeInteger(target.offset) !== true ||
          target.offset < 0 ||
          target.offset + 4 > target.value.buffer.length ||
          Number.isInteger(value) !== true ||
          value < -2147483648 ||
          value > 2147483647
        ) {
          throw new Error('Non writable');
        }
        return target.value.buffer.writeInt32LE(value, target.offset);
      }
      case 4:
        // Symbol lookup is an allowlist of simulated functions, not dlsym on the Mac.
        if (Object.hasOwn(runtimeFunctions, target) !== true) {
          host.reportFailure('UNSUPPORTED_SYMBOL');
          throw new Error('Unsupported runtime symbol');
        }
        return new Pointer(target);
      case 5: {
        const symbol = typeof target === 'string' ? target : target?.value;
        if (Object.hasOwn(runtimeFunctions, symbol) !== true) {
          host.reportFailure('UNSUPPORTED_SYMBOL');
          throw new Error('Unsupported runtime symbol');
        }

        // The ABI keeps a signature slot after the symbol; actual arguments follow.
        return runtimeFunctions[symbol](...args.slice(2));
      }
      case 6:
        // Pointer arithmetic preserves the payload; actual access is checked when read or written.
        if (
          target instanceof Pointer !== true ||
          Number.isSafeInteger(parameter) !== true ||
          Number.isSafeInteger(target.offset + parameter) !== true
        ) {
          throw new Error('Invalid pointer offset');
        }
        return new Pointer(target.value, target.offset + parameter);
      case 7:
        // Blocks retain a guest callback for the invoke selector; no native block is allocated.
        if (typeof parameter !== 'function') {
          throw new Error('Invalid block callback');
        }
        return new Block(target, parameter);
    }
  }

  // Only the ABI callable and inert companion function enter the challenge's
  // environment object. Base64 adapters retain guest-callable function shapes.
  const Environment = registerClass('IGDJavaScriptEnv', ['0', 'br']);

  // Method syntax keeps these callbacks non-constructible, matching JSExport.
  // Forward the receiver unchanged so detached calls still fail its type check.
  const methods = {
    executeBridgeOperation(...args) {
      return Reflect.apply(executeBridgeOperation, this, args);
    },
    setPairID() {},
  };
  const bridge = nativeFunction(methods.executeBridgeOperation, true);
  const pair = nativeFunction(methods.setPairID, true);
  const makeNativeEnvironment = globalThis.nativeEnvironment;
  delete globalThis.nativeEnvironment;
  globalThis.__createEnvironment = () => {
    const simulated = new Environment(pair, bridge);
    const native = makeNativeEnvironment((...args) => Reflect.apply(bridge, simulated, args));
    Object.defineProperty(native, '0', { value: native.setPairID });
    return native;
  };
  globalThis.__runtimeStats = () => ({ failed, operationCount });
  globalThis.a2b = nativeFunction((value) => host.decodeBase64(value));
  globalThis.b2a = nativeFunction((value) => host.encodeBase64(value));

  // Stack formatting hooks are observable by iOSGuard and belong only to this
  // disposable guest realm.
  Error.stackTraceLimit = 100;
  Error.prepareStackTrace = (error, frames) => {
    // When supplied call-site frames, format only their runtime labels; the error
    // message itself is not needed for these observations.
    let result = [];
    for (let index = 0; index < frames.length; index += 1) {
      const frame = frames[index];
      const fn = frame.getFunction();
      let name = frame.getFunctionName() ?? '';
      if (name !== '' && frame.getMethodName() !== null && name !== frame.getMethodName()) {
        name = '';
      }
      if (frames[index + 1]?.getFunctionName() === 'runInContext') {
        result.push('global code@');
        break;
      }
      if (name === '__executeChallenge') {
        break;
      }
      if (fn?.constructor?.name === 'AsyncFunction') {
        result.push('@');
      }
      if (fn?.__objC_native_function === true) {
        result = ['@[native code]'];
      } else if (name === 'eval') {
        if (frame.getEvalOrigin()?.includes('device_challenge_setup.vm') === true) {
          result.push('@');
        } else {
          result.push('eval code@', 'eval@[native code]');
        }
      } else {
        result.push(name + '@' + (frame.isNative() === true ? '[native code]' : ''));
      }
    }

    return result.join('\n');
  };
}

// Each execution creates one realm. Retain native callbacks in this closure and
// remove their global names before evaluating server-supplied JavaScript.
globalThis.runChallenge = (() => {
  const gzip = globalThis.nativeGzip;
  const reportFailure = globalThis.nativeFailure;
  delete globalThis.nativeGzip;
  delete globalThis.nativeFailure;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const limit = 2097152;

  // Encode a binary string (one byte per character), including padding. This is
  // not a UTF-8 encoder; memory and compressed data must keep their exact bytes.
  function encode(value) {
    if (typeof value !== 'string' || value.length > limit) {
      throw new Error('Invalid binary input');
    }
    let result = '';
    for (let i = 0; i < value.length; i += 3) {
      const a = value.charCodeAt(i) & 255;
      const b = value.charCodeAt(i + 1) & 255;
      const c = value.charCodeAt(i + 2) & 255;
      result +=
        alphabet[a >> 2] +
        alphabet[((a & 3) << 4) | (b >> 4)] +
        (i + 1 < value.length ? alphabet[((b & 15) << 2) | (c >> 6)] : '=') +
        (i + 2 < value.length ? alphabet[c & 63] : '=');
    }
    return result;
  }

  // Accept standard/URL-safe base64 alphabets and skip non-alphabet characters,
  // including padding. Return a binary string rather than decoding UTF-8 text.
  function decode(value) {
    if (typeof value !== 'string' || value.length > limit * 2) {
      throw new Error('Invalid base64 input');
    }
    let bits = 0;
    let count = 0;
    let result = '';
    for (const character of value.replaceAll('-', '+').replaceAll('_', '/')) {
      const n = alphabet.indexOf(character);
      if (n < 0) {
        continue;
      }
      bits = (bits << 6) | n;
      count += 6;
      if (count >= 8) {
        count -= 8;
        result += String.fromCharCode((bits >> count) & 255);
      }
    }
    return result;
  }

  // Byte storage shared by simulated NSData objects and pointers. DataView
  // honours subarray byte offsets, with little-endian reads/writes for the ABI.
  class Memory extends Uint8Array {
    // Read an unsigned 32-bit value relative to this view, not the full ArrayBuffer.
    readUInt32LE(offset) {
      return new DataView(this.buffer, this.byteOffset, this.byteLength).getUint32(offset, true);
    }

    // Read the same four bytes as a signed integer.
    readInt32LE(offset) {
      return new DataView(this.buffer, this.byteOffset, this.byteLength).getInt32(offset, true);
    }

    // Write a signed value and return the next byte offset expected by the bridge.
    writeInt32LE(value, offset) {
      new DataView(this.buffer, this.byteOffset, this.byteLength).setInt32(offset, value, true);
      return offset + 4;
    }
  }

  // Execute one attempt with a fresh reflection index, bridge and allocation budget.
  // Swift supplies pinned app binding, generated installation IDs and challenge scripts.
  // Return a bounded primitive string; Swift owns errors and context lifetime.
  return function (input) {
    const database = new RuntimeDatabase();
    let allocated = 0;
    let failure = undefined;

    // Charge allocations cumulatively; releasing a guest object does not reset
    // the budget and permit unbounded allocation churn.
    const reserve = (length) => {
      if (Number.isSafeInteger(length) !== true || length < 0 || length > limit || allocated + length > limit * 8) {
        throw new Error('Allocation limit');
      }
      allocated += length;
    };

    // Copy binary-string bytes into tracked storage for receipt and gzip results.
    const bytes = (value) => {
      reserve(value.length);
      return Memory.from(value, (character) => character.charCodeAt(0));
    };

    // The bridge captures this facade and deletes its global name before eval.
    // Reflection operations remain tied to this context's live runtime and installation IDs.
    globalThis.__runtimeHost = Object.freeze({
      reportFailure: (code) => {
        failure = code;
        reportFailure(code);
      },
      isMainThread: input.isMainThread,
      deviceId: input.deviceId,
      bundleInstanceId: input.bundleInstanceId,
      appInfo: JSON.stringify(input.model.appInfo),
      jsValueOffsets: input.model.jsValueOffsets,
      hasReceipt: typeof input.model.receipt === 'string' && input.model.receipt.length > 0,
      receipt: () => bytes(decode(input.model.receipt)),
      allocate: (length) => {
        reserve(length);
        return new Memory(length);
      },

      // Validate the range before crossing into Swift; bytes travel as base64
      // strings, never raw pointers into JavaScriptCore memory.
      gzip: (buffer, offset, length) => {
        if (
          buffer instanceof Memory !== true ||
          Number.isSafeInteger(offset) !== true ||
          offset < 0 ||
          Number.isSafeInteger(length) !== true ||
          length < 0 ||
          offset + length > buffer.length
        ) {
          throw new Error('Invalid gzip range');
        }
        reserve(length);
        let binary = '';
        for (const n of buffer.subarray(offset, offset + length)) {
          binary += String.fromCharCode(n);
        }
        return bytes(decode(gzip(encode(binary))));
      },
      decodeBase64: decode,
      encodeBase64: encode,
      isClass: (name) => database.isClass(name),

      // Return only the declaring class/index needed by bridge pointers.
      lookupMethod: (name, selector) => {
        const method = database.findMethod(name, selector);
        return method === undefined ? undefined : { class: method.class, methodIdx: method.methodIdx };
      },

      // An unavailable native type encoding is a failed observation.
      methodSignature: (name, index) => {
        const encoding = database.method(name, index).encoding;
        if (encoding === null) {
          failure = 'UNKNOWN_TYPE_ENCODING';
          reportFailure(failure);
          throw new Error('Unknown type');
        }
        return encoding;
      },
      classCount: database.classes.size,
      imageCount: database.images.size,
      methodCount: (name) => database.classRecord(name)?.methods.length ?? 0,
      classImage: (name) => database.classImage(name),
      methodName: (name, index) => database.method(name, index).selector,
      methodImage: (name, index) => database.methodImage(name, index),
      imageName: (index) => database.record('images', index).text,
      className: (index) => database.record('classes', index).text,
      imageClassCount: (name) => database.imageClasses(name)?.length ?? null,
      imageClass: (name, index) => database.imageClasses(name)?.[index] ?? '',
    });
    bridge();

    // Direct eval preserves Script completion values and keeps server code away
    // from host bindings: the evaluator is created in the global guest scope.
    const evaluate = (0, eval);
    evaluate(input.setup);
    const challenge = evaluate(input.challenge);
    if (typeof challenge !== 'function') {
      throw new Error('Challenge is not callable');
    }

    // The ABI expects two invocations: bind the environment, then execute with
    // an empty options object. Both stay inside the disposable worker deadline.
    const result = challenge(globalThis.__createEnvironment())({});

    // Caught guest errors must not hide a failed reflection or memory observation.
    // Return only primitive strings so Swift never touches guest objects/getters.
    if (
      failure !== undefined ||
      globalThis.__runtimeStats().failed === true ||
      typeof result !== 'string' ||
      result.length === 0 ||
      result.length > limit
    ) {
      throw new Error('Challenge failed');
    }
    return result;
  };
})();
