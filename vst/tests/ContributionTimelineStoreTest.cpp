/**
 * Console harness for contribution timeline persistence + export JSON.
 * Built as EXCLUDE_FROM_ALL; run with: cmake --build . --target ContributionTimelineStoreTest && ./ContributionTimelineStoreTest
 */
#include "../src/ContributionTimeline.h"
#include <cstdio>
#include <cstdlib>

namespace
{
    int failures = 0;

    void expect(bool condition, const char* message)
    {
        if (!condition)
        {
            std::fprintf(stderr, "FAIL: %s\n", message);
            ++failures;
        }
        else
        {
            std::printf("ok: %s\n", message);
        }
    }
}

int main()
{
    ContributionTimelineStore store;
    store.loadDemoEntries();
    expect(store.size() == 5, "demo entries load five notes");

    const auto tree = store.toValueTree();
    expect(tree.isValid() && tree.hasType("ContributionTimeline"), "ValueTree type is ContributionTimeline");
    expect(tree.getNumChildren() == 5, "ValueTree has five Entry children");

    expect(ContributionTimelineStore::roundTripJsonMatches(store), "ValueTree round-trip preserves JSON export");

    ContributionTimelineStore restored;
    restored.fromValueTree(tree);
    expect(restored.size() == 5, "restored store keeps five notes");

    const auto json = juce::JSON::toString(restored.toJsonVar());
    expect(json.contains("Neon Alley") == false, "JSON is note fields only");
    expect(json.contains("\"sessionTime\""), "JSON export includes sessionTime");
    expect(json.contains("Laid down the original instrumental bed"), "JSON export includes description text");

    restored.updateEntry(1, { "00:44", "Avery Stone", "Updated verse melody" });
    const auto updated = restored.getEntries();
    expect(updated.size() == 5 && updated[1].description == "Updated verse melody", "updateEntry replaces a note");

    restored.removeEntry(0);
    expect(restored.size() == 4, "removeEntry drops a note");

    restored.clear();
    expect(restored.size() == 0, "clear empties the store");

    if (failures != 0)
    {
        std::fprintf(stderr, "%d contribution timeline store test(s) failed\n", failures);
        return EXIT_FAILURE;
    }

    std::printf("All contribution timeline store tests passed.\n");
    return EXIT_SUCCESS;
}

