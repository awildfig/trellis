/* Emit the reviewed, candle-safe subset of the official abstract catalogue. */
#include <math.h>
#include <stdio.h>
#include <string.h>
#include "ta_libc.h"

static void string(const char *value)
{
    putchar('"');
    for (const unsigned char *p = (const unsigned char *) value; *p; p++) {
        if (*p == '"' || *p == '\\')
            printf("\\%c", *p);
        else if (*p < 32)
            printf("\\u%04x", *p);
        else
            putchar(*p);
    }
    putchar('"');
}

static void choices(const TA_OptInputParameterInfo *spec)
{
    putchar('[');
    if (spec->type == TA_OptInput_IntegerList) {
        const TA_IntegerList *list = spec->dataSet;
        for (unsigned int i = 0; i < list->nbElement; i++) {
            if (i) putchar(',');
            printf("[%d,", list->data[i].value);
            string(list->data[i].string);
            putchar(']');
        }
    } else {
        const TA_RealList *list = spec->dataSet;
        for (unsigned int i = 0; i < list->nbElement; i++) {
            if (i) putchar(',');
            printf("[%.17g,", list->data[i].value);
            string(list->data[i].string);
            putchar(']');
        }
    }
    putchar(']');
}

static void describe(const TA_FuncInfo *info, void *opaque)
{
    int *remaining = opaque;
    const TA_InputParameterInfo *input;
    /* One OHLCV source or one scalar series (the selected pair's close).
     * Path-dependent indicators may never converge with a rolling history. */
    if (info->nbInput != 1 || (info->flags & TA_FUNC_FLG_PATH_DEP) ||
        TA_GetInputParameterInfo(info->handle, 0, &input) != TA_SUCCESS ||
        input->type == TA_Input_Integer ||
        (input->type == TA_Input_Price &&
         (input->flags & (TA_IN_PRICE_OPENINTEREST | TA_IN_PRICE_TIMESTAMP))))
        return;

    if ((*remaining)++) puts(",");
    printf("{\"function\":");
    string(info->name);
    printf(",\"group\":");
    string(info->group);
    printf(",\"hint\":");
    string(info->hint);
    printf(",\"close\":%s,\"volume\":%s,\"params\":[",
           input->type == TA_Input_Real ? "true" : "false",
           input->type == TA_Input_Price && (input->flags & TA_IN_PRICE_VOLUME) ? "true" : "false");

    for (unsigned int i = 0; i < info->nbOptInput; i++) {
        const TA_OptInputParameterInfo *spec;
        TA_GetOptInputParameterInfo(info->handle, i, &spec);
        if (i) putchar(',');
        printf("{\"key\":");
        string(spec->paramName);
        printf(",\"label\":");
        string(spec->displayName);
        printf(",\"def\":%.17g,\"int\":%s", spec->defaultValue,
               spec->type == TA_OptInput_IntegerRange || spec->type == TA_OptInput_IntegerList ? "true" : "false");
        if (spec->type == TA_OptInput_IntegerRange) {
            const TA_IntegerRange *range = spec->dataSet;
            /* Bound an operator's window to a size the desk can warm up offline. */
            int max = range->max > 2000 ? 2000 : range->max;
            printf(",\"min\":%d,\"max\":%d", range->min, max < spec->defaultValue ? (int) spec->defaultValue : max);
        } else if (spec->type == TA_OptInput_RealRange) {
            const TA_RealRange *range = spec->dataSet;
            printf(",\"min\":%.17g,\"max\":%.17g", range->min, range->max);
        } else {
            printf(",\"choices\":");
            choices(spec);
        }
        putchar('}');
    }
    printf("],\"outputs\":[");
    int written = 0;
    for (unsigned int i = 0; i < info->nbOutput; i++) {
        const TA_OutputParameterInfo *spec;
        TA_GetOutputParameterInfo(info->handle, i, &spec);
        /* Absolute bar indices depend on how much history was loaded. */
        if (spec->flags & TA_OUT_BAR_INDEX) continue;
        if (written++) putchar(',');
        printf("{\"index\":%u,\"name\":", i);
        string(spec->paramName);
        printf(",\"int\":%s,\"kind\":", spec->type == TA_Output_Integer ? "true" : "false");
        if (spec->flags & TA_OUT_PATTERN_BULL_BEAR) string("directional");
        else if (spec->flags & TA_OUT_PATTERN_COLOR) string("colour");
        else if (spec->flags & TA_OUT_PATTERN_BOOL) string("pattern");
        else string("number");
        putchar('}');
    }
    printf("]}");
}

int main(void)
{
    if (TA_Initialize() != TA_SUCCESS) return 1;
    int count = 0;
    puts("[");
    if (TA_ForEachFunc(describe, &count) != TA_SUCCESS) return 1;
    puts("\n]");
    return TA_Shutdown() == TA_SUCCESS ? 0 : 1;
}
