#include <stdint.h>

uint64_t SpillwayTailcatBegin(void);
void SpillwayTailcatCancel(uint64_t handle);
void SpillwayTailcatRelease(uint64_t handle);
char *SpillwayTailcatActivity(uint64_t handle, const char *address, const char *token, const char *payload);
char *SpillwayTailcatResetCredit(uint64_t handle, const char *address, const char *token, const char *payload);
char *SpillwayTailcatLink(uint64_t handle, const char *address, const char *token, const char *payload);
char *SpillwayTailcatRequest(uint64_t handle, const char *address, const char *token, const char *kind, const char *argument);
char *SpillwayTailcatUI(uint64_t handle, const char *address, const char *token, const char *have);
char *SpillwayTailcatSnapshot(uint64_t handle, const char *address, const char *token, const char *rangeID);
char *SpillwayTailcatConfirm(uint64_t handle, const char *address, const char *token, const char *invitation);
void SpillwayTailcatFree(char *value);
void SpillwayTailcatWarm(const char *address);
void SpillwayTailcatForget(const char *address);
char *SpillwayLanRequest(uint64_t handle, const char *endpoint, const char *pin, const char *token, const char *kind, const char *argument);
