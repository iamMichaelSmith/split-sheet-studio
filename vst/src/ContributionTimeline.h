#pragma once

#include <juce_data_structures/juce_data_structures.h>
#include <vector>

struct ContributionTimelineEntry
{
    juce::String sessionTime;
    juce::String contributor;
    juce::String description;

    bool isEmpty() const
    {
        return sessionTime.trim().isEmpty()
            && contributor.trim().isEmpty()
            && description.trim().isEmpty();
    }
};

/** Thread-safe project-local contribution notes. Never read or written from the audio thread. */
class ContributionTimelineStore
{
public:
    static constexpr int maxEntries = 64;

    void clear();
    void setEntries(std::vector<ContributionTimelineEntry> nextEntries);
    void addEntry(ContributionTimelineEntry entry);
    void updateEntry(int index, ContributionTimelineEntry entry);
    void removeEntry(int index);
    std::vector<ContributionTimelineEntry> getEntries() const;
    int size() const;

    juce::ValueTree toValueTree() const;
    void fromValueTree(const juce::ValueTree& tree);
    juce::var toJsonVar() const;
    void loadDemoEntries();

    /** Round-trip helpers used by the console persistence/export test. */
    static bool roundTripJsonMatches(const ContributionTimelineStore& store);

private:
    mutable juce::CriticalSection lock;
    std::vector<ContributionTimelineEntry> entries;
};
