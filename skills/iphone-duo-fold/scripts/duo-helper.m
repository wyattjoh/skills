// Runs inside the simulator (xcrun simctl spawn). Posts the vendor-defined HID event that
// Device Hub's hinge slider and rotate buttons send, and reads the angle back from CoreMotion.
//   duo-helper angle <0-180>    duo-helper orient <value>    duo-helper get
// The event format comes from the projects credited in references/how-it-works.md. Private and undocumented.
#import <Foundation/Foundation.h>
#include <mach/mach_time.h>

typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
extern IOHIDEventRef IOHIDEventCreateVendorDefinedEvent(CFAllocatorRef, uint64_t time, uint32_t usagePage,
    uint32_t usage, uint32_t version, const uint8_t *data, CFIndex length, uint32_t options);
extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreateWithType(CFAllocatorRef, int type, CFDictionaryRef);
extern void IOHIDEventSystemClientDispatchEvent(IOHIDEventSystemClientRef, IOHIDEventRef);
extern CFDataRef IOCFSerialize(CFTypeRef, CFOptionFlags);

@interface CMAngle : NSObject
- (float)angleDegrees;
- (float)mechanicalAngleDegrees;
@end
@interface CMAngleManager : NSObject
+ (BOOL)isAvailable;
- (void)startAngleUpdatesToQueue:(NSOperationQueue *)queue handler:(void (^)(CMAngle *))handler;
- (void)stopAngleUpdates;
@end

static int post(NSString *source, NSString *type, id value) {
    IOHIDEventSystemClientRef client = IOHIDEventSystemClientCreateWithType(NULL, 4 /* simple */, NULL);
    if (!client) { fprintf(stderr, "duo-helper: no HID event system client\n"); return 1; }
    NSDictionary *payload = @{ @"provider": @"com.apple.Virtualization.VirtualMachines",
                               @"source": source, @"type": type, @"value": value };
    NSData *data = CFBridgingRelease(IOCFSerialize((__bridge CFTypeRef)payload, 1 /* binary */));
    if (!data) { fprintf(stderr, "duo-helper: could not serialize the payload\n"); return 1; }
    IOHIDEventRef event = IOHIDEventCreateVendorDefinedEvent(NULL, mach_absolute_time(), 0xFF61, 0x5B, 0,
                                                             data.bytes, (CFIndex)data.length, 0);
    IOHIDEventSystemClientDispatchEvent(client, event);
    usleep(100000); // delivery is asynchronous; exiting at once can drop the event
    return 0;
}

static int get(void) {
    Class cls = NSClassFromString(@"CMAngleManager");
    if (!cls || ![cls isAvailable]) { fprintf(stderr, "duo-helper: this simulator reports no hinge\n"); return 1; }
    CMAngleManager *manager = [[cls alloc] init];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block double degrees = -1;
    [manager startAngleUpdatesToQueue:[NSOperationQueue new] handler:^(CMAngle *angle) {
        degrees = [angle respondsToSelector:@selector(mechanicalAngleDegrees)] ? angle.mechanicalAngleDegrees
                                                                              : angle.angleDegrees;
        dispatch_semaphore_signal(done);
    }];
    long late = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
    [manager stopAngleUpdates];
    if (late) { fprintf(stderr, "duo-helper: no hinge angle within 3 s\n"); return 1; }
    printf("%.1f\n", degrees);
    return 0;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        NSString *command = argc > 1 ? @(argv[1]) : @"";
        if ([command isEqual:@"get"]) return get();
        if ([command isEqual:@"angle"] && argc == 3)
            return post(@"hinge-slider-control", @"range", @(fmin(fmax(atof(argv[2]), 0), 180)));
        if ([command isEqual:@"orient"] && argc == 3)
            return post(@"orientation-picker-control", @"enum", @(argv[2]));
        fprintf(stderr, "usage: duo-helper angle <0-180> | orient <value> | get\n");
        return 64;
    }
}
