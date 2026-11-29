// Google Home Sign-in - read-only runtime interface
// Part of homebridge-nest-accfactory
//
// Defines the Swift/Objective-C metadata boundary. A snapshot belongs to one
// challenge execution; native addresses and invocation APIs are not exposed.

// Define Apple frameworks
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface RuntimeMetadataObjC : NSObject

// Require a complete snapshot before the instance can serve metadata requests.
- (instancetype)init NS_UNAVAILABLE;
+ (instancetype)new NS_UNAVAILABLE;

@property(nonatomic, readonly) NSArray<NSString *> *names;
@property(nonatomic, readonly) NSArray<NSString *> *images;

// Collect bounded system class/image identities. Call makeWithError from Swift.
+ (nullable instancetype)makeWithError:(NSError **)error;
- (nullable instancetype)initWithError:(NSError **)error;

// Accept tables, class and imageClasses JSON requests; return bounded JSON or an error.
- (nullable NSString *)query:(NSString *)text error:(NSError **)error;

@end

NS_ASSUME_NONNULL_END
