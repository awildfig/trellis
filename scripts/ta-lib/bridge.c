/* A small WebAssembly bridge to the official TA-Lib abstract API.
 * Inputs are contiguous OHLCV columns; optional inputs follow the order
 * recorded in the catalogue. Only the requested output is returned to Node.
 */
#include <math.h>
#include <stdlib.h>
#include "ta_libc.h"

#define OHLCV (TA_IN_PRICE_OPEN | TA_IN_PRICE_HIGH | TA_IN_PRICE_LOW | TA_IN_PRICE_CLOSE | TA_IN_PRICE_VOLUME)

static const TA_FuncInfo *function(const char *name)
{
    const TA_FuncHandle *handle;
    const TA_FuncInfo *info;
    if (TA_GetFuncHandle(name, &handle) != TA_SUCCESS ||
        TA_GetFuncInfo(handle, &info) != TA_SUCCESS)
        return NULL;
    return info;
}

static TA_ParamHolder *options(const TA_FuncInfo *info, const double *values)
{
    TA_ParamHolder *params;
    if (TA_ParamHolderAlloc(info->handle, &params) != TA_SUCCESS)
        return NULL;
    for (unsigned int i = 0; i < info->nbOptInput; i++) {
        const TA_OptInputParameterInfo *spec;
        TA_RetCode status = TA_GetOptInputParameterInfo(info->handle, i, &spec);
        if (status == TA_SUCCESS) {
            if (spec->type == TA_OptInput_IntegerRange || spec->type == TA_OptInput_IntegerList)
                status = TA_SetOptInputParamInteger(params, i, (TA_Integer) values[i]);
            else
                status = TA_SetOptInputParamReal(params, i, values[i]);
        }
        if (status != TA_SUCCESS) {
            TA_ParamHolderFree(params);
            return NULL;
        }
    }
    return params;
}

int trellis_ta_lookback(const char *name, const double *values)
{
    const TA_FuncInfo *info = function(name);
    if (!info)
        return -1;
    TA_ParamHolder *params = options(info, values);
    if (!params)
        return -1;
    TA_Integer count = -1;
    if (TA_GetLookback(params, &count) != TA_SUCCESS)
        count = -1;
    TA_ParamHolderFree(params);
    return count;
}

int trellis_ta_series(const char *name, const double *values, int size,
                      const double *input, unsigned int selected,
                      void *output, int *bounds)
{
    const TA_FuncInfo *info = function(name);
    if (!info || size <= 0 || info->nbInput != 1 || selected >= info->nbOutput)
        return TA_BAD_PARAM;
    const TA_InputParameterInfo *in;
    if (TA_GetInputParameterInfo(info->handle, 0, &in) != TA_SUCCESS)
        return TA_BAD_PARAM;
    TA_ParamHolder *params = options(info, values);
    if (!params)
        return TA_BAD_PARAM;

    TA_RetCode status = TA_BAD_PARAM;
    if (in->type == TA_Input_Real)
        status = TA_SetInputParamRealPtr(params, 0, input + 3 * size);
    else if (in->type == TA_Input_Price && !(in->flags & (TA_IN_PRICE_OPENINTEREST | TA_IN_PRICE_TIMESTAMP)))
        status = TA_SetInputParamPricePtr(params, 0, input, input + size,
                                         input + 2 * size, input + 3 * size,
                                         input + 4 * size, NULL);

    void **scratch = calloc(info->nbOutput, sizeof(*scratch));
    if (!scratch) {
        TA_ParamHolderFree(params);
        return TA_ALLOC_ERR;
    }
    for (unsigned int i = 0; status == TA_SUCCESS && i < info->nbOutput; i++) {
        const TA_OutputParameterInfo *out;
        status = TA_GetOutputParameterInfo(info->handle, i, &out);
        if (status != TA_SUCCESS)
            break;
        if (i != selected)
            scratch[i] = malloc((size_t) size * sizeof(double));
        void *target = i == selected ? output : scratch[i];
        if (!target) {
            status = TA_ALLOC_ERR;
            break;
        }
        status = out->type == TA_Output_Integer
            ? TA_SetOutputParamIntegerPtr(params, i, target)
            : TA_SetOutputParamRealPtr(params, i, target);
    }
    if (status == TA_SUCCESS)
        status = TA_CallFunc(params, 0, size - 1, &bounds[0], &bounds[1]);

    for (unsigned int i = 0; i < info->nbOutput; i++)
        free(scratch[i]);
    free(scratch);
    TA_ParamHolderFree(params);
    return status;
}
