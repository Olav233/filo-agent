#include <stdint.h>
#include <string.h>
#include "quickjs.h"
#include "driver.inc"

#define INPUT_CAPACITY (1024 * 1024)
#define OUTPUT_CAPACITY (256 * 1024)

static char input[INPUT_CAPACITY + 1];
static const char *output;
static JSRuntime *runtime;
static JSContext *context;
static JSValue driver;
static const char *previous_result;

static uint32_t failure(const char *message) {
    output = message;
    return (uint32_t)strlen(message);
}

uint32_t ptc_input(void) {
    return (uint32_t)(uintptr_t)input;
}

uint32_t ptc_output(void) {
    return (uint32_t)(uintptr_t)output;
}

uint32_t ptc_step(uint32_t length) {
    if (length > INPUT_CAPACITY) {
        return failure("{\"state\":\"error\",\"error\":\"Sandbox input limit exceeded\"}");
    }
    if (runtime == NULL) {
        runtime = JS_NewRuntime();
        if (runtime == NULL) return failure("{\"state\":\"error\",\"error\":\"Sandbox memory limit exceeded\"}");
        JS_SetMemoryLimit(runtime, 8 * 1024 * 1024);
        JS_SetMaxStackSize(runtime, 128 * 1024);
        context = JS_NewContext(runtime);
        if (context == NULL) return failure("{\"state\":\"error\",\"error\":\"Sandbox memory limit exceeded\"}");
        driver = JS_Eval(context, ptc_driver, sizeof ptc_driver - 1, "<driver>", JS_EVAL_TYPE_GLOBAL);
    }
    if (previous_result != NULL) {
        JS_FreeCString(context, previous_result);
        previous_result = NULL;
    }
    input[length] = '\0';
    JSValue command = JS_ParseJSON(context, input, length, "<command>");
    if (JS_IsException(command)) goto exception;
    JSValue called = JS_Call(context, driver, JS_UNDEFINED, 1, &command);
    JS_FreeValue(context, command);
    if (JS_IsException(called)) goto exception;
    JS_FreeValue(context, called);

    JSContext *job_context;
    int pending;
    while ((pending = JS_ExecutePendingJob(runtime, &job_context)) > 0) {}
    if (pending < 0) goto exception;

    JSValue state = JS_Call(context, driver, JS_UNDEFINED, 0, NULL);
    if (JS_IsException(state)) goto exception;
    size_t size;
    previous_result = JS_ToCStringLen(context, &size, state);
    JS_FreeValue(context, state);
    if (previous_result == NULL) goto exception;
    if (size > OUTPUT_CAPACITY) {
        return failure("{\"state\":\"error\",\"error\":\"Sandbox output limit exceeded\"}");
    }
    output = previous_result;
    return (uint32_t)size;

exception:
    return failure("{\"state\":\"error\",\"error\":\"Sandbox evaluation failed or memory limit exceeded\"}");
}
