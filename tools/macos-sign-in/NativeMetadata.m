// Google Home Sign-in - system runtime metadata
// Part of homebridge-nest-accfactory
//
// Collects class identities, method encodings and framework paths for one execution.
// Raw Class and Method pointers stay in Objective-C; the JavaScript boundary receives
// bounded JSON records and cannot invoke native selectors or read process memory.
// Code version 2026.11.29

// Define our modules
#import "NativeMetadata.h"

// Define system interfaces
#import <objc/runtime.h>
#import <dlfcn.h>

// Restrict the snapshot to operating-system images before inspecting their classes.
static NSString *systemPath(const char *value) {
    if (value == NULL) {
        return nil;
    }

    NSString *path = [NSString stringWithUTF8String:value];
    return path.length <= 2048 && ([path hasPrefix:@"/System/"] || [path hasPrefix:@"/usr/lib/"]) ? path : nil;
}

// Keep native errors independent of private paths, class names and remote input.
static id fail(NSError **error) {
    if (error) {
        *error = [NSError errorWithDomain:@"RuntimeMetadata" code:1 userInfo:nil];
    }

    return nil;
}

@implementation RuntimeMetadataObjC {
    NSDictionary<NSString *, NSArray<NSString *> *> *_imageClasses;
    NSSet<NSString *> *_allowed;
    NSMutableDictionary<NSString *, NSDictionary *> *_cache;
}

// Require an initialized snapshot rather than exposing NSObject's empty initializer.
+ (instancetype)makeWithError:(NSError **)error {
    return [[self alloc] initWithError:error];
}

// Snapshot class/image identities once. Swift metatype bridging can message
// non-NSObject root classes, so discovery and pointer handling stay in Objective-C.
- (instancetype)initWithError:(NSError **)error {
    self = [super init];
    if (self == nil) {
        return nil;
    }

    unsigned int count = 0;
    Class *classes = objc_copyClassList(&count);
    if (classes == NULL || count > 100000) {
        free(classes);
        return fail(error);
    }

    NSMutableDictionary *records = [NSMutableDictionary dictionary];
    for (unsigned int index = 0; index < count; index++) {
        Class type = classes[index];
        NSString *path = systemPath(class_getImageName(type));
        if (path == nil) {
            continue;
        }

        NSString *name = [NSString stringWithUTF8String:class_getName(type)];
        if (name.length > 512) {
            continue;
        }
        if (records[path] == nil) {
            records[path] = [NSMutableArray array];
        }
        [records[path] addObject:name];
    }
    free(classes);

    // Stable catalogs provide repeatable indices. Method records are resolved
    // lazily and retain the native per-class method order.
    if (records.count > 4096) {
        return fail(error);
    }

    NSMutableArray *names = [NSMutableArray array];
    NSMutableDictionary *groups = [NSMutableDictionary dictionary];
    for (NSString *path in records) {
        NSArray *group = [records[path] sortedArrayUsingSelector:@selector(compare:)];
        groups[path] = group;
        [names addObjectsFromArray:group];
    }
    _names = [names sortedArrayUsingSelector:@selector(compare:)];
    _images = [records.allKeys sortedArrayUsingSelector:@selector(compare:)];
    _allowed = [NSSet setWithArray:_names];
    _imageClasses = [groups copy];
    _cache = [NSMutableDictionary dictionary];
    return self;
}

// Resolve only snapshotted classes. Cache names and encodings, never native pointers.
- (NSDictionary *)classRecord:(NSString *)name error:(NSError **)error {
    if (_cache[name]) {
        return _cache[name];
    }
    if ([_allowed containsObject:name] == NO) {
        return nil;
    }

    Class type = objc_lookUpClass(name.UTF8String);
    NSString *path = type == Nil ? nil : systemPath(class_getImageName(type));
    if (path == nil) {
        return nil;
    }

    unsigned int count = 0;
    Method *methods = class_copyMethodList(type, &count);
    if (count > 16384) {
        free(methods);
        return fail(error);
    }

    NSMutableArray *entries = [NSMutableArray array];
    for (unsigned int index = 0; index < count; index++) {
        Method method = methods[index];
        const char *raw = method_getTypeEncoding(method);
        if (raw == NULL) {
            free(methods);
            return fail(error);
        }

        NSString *selector = [NSString stringWithUTF8String:sel_getName(method_getName(method))];
        NSString *encoding = [NSString stringWithUTF8String:raw];
        if (selector.length > 2048 || encoding.length > 4096) {
            free(methods);
            return fail(error);
        }

        // Implementation images may differ from the declaring class's image.
        Dl_info info = {0};
        NSString *image = dladdr((const void *)method_getImplementation(method), &info) ? systemPath(info.dli_fname) : nil;
        [entries addObject:@[selector, encoding, image ?: NSNull.null]];
    }
    free(methods);

    // Keep the declaring class with its methods. The JavaScript bridge follows
    // superclass links without changing inherited method identity.
    Class parent = class_getSuperclass(type);
    NSDictionary *row = @{
        @"text": name,
        @"superclass": parent == Nil ? NSNull.null : [NSString stringWithUTF8String:class_getName(parent)],
        @"image": path,
        @"methods": entries
    };
    _cache[name] = row;
    return row;
}

// Validate the read-only request shape and bound the serialized response before
// returning it to Swift. Unknown classes/images are represented as JSON null.
- (NSString *)query:(NSString *)text error:(NSError **)error {
    if ([text lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 4096) {
        return fail(error);
    }

    id request = [NSJSONSerialization JSONObjectWithData:[text dataUsingEncoding:NSUTF8StringEncoding] options:0 error:NULL];
    if ([request isKindOfClass:NSDictionary.class] == NO || [request[@"op"] isKindOfClass:NSString.class] == NO) {
        return fail(error);
    }

    NSString *operation = request[@"op"];
    id result = nil;
    if ([operation isEqualToString:@"tables"]) {
        result = @{ @"classes": _names, @"images": _images };
    } else {
        NSString *name = request[@"name"];
        if ([name isKindOfClass:NSString.class] == NO || name.length > 2048) {
            return fail(error);
        }

        if ([operation isEqualToString:@"imageClasses"]) {
            result = _imageClasses[name] ?: NSNull.null;
        } else if ([operation isEqualToString:@"class"]) {
            result = [self classRecord:name error:error];
            if (error && *error) {
                return nil;
            }
            result = result ?: NSNull.null;
        } else {
            return fail(error);
        }
    }

    NSData *data = [NSJSONSerialization dataWithJSONObject:result options:NSJSONWritingFragmentsAllowed error:NULL];
    if (data == nil || data.length > 8 * 1024 * 1024) {
        return fail(error);
    }

    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}
@end
