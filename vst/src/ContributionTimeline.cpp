#include "ContributionTimeline.h"

namespace
{
    juce::String clampField(juce::String value, int maxLength = 240)
    {
        value = value.trim();
        if (value.length() > maxLength)
            return value.substring(0, maxLength);
        return value;
    }

    ContributionTimelineEntry sanitize(ContributionTimelineEntry entry)
    {
        entry.sessionTime = clampField(entry.sessionTime);
        entry.contributor = clampField(entry.contributor);
        entry.description = clampField(entry.description);
        return entry;
    }
}

void ContributionTimelineStore::clear()
{
    const juce::ScopedLock scoped(lock);
    entries.clear();
}

void ContributionTimelineStore::setEntries(std::vector<ContributionTimelineEntry> nextEntries)
{
    std::vector<ContributionTimelineEntry> cleaned;
    cleaned.reserve(juce::jmin(static_cast<int>(nextEntries.size()), maxEntries));
    for (auto& entry : nextEntries)
    {
        auto sanitized = sanitize(std::move(entry));
        if (sanitized.isEmpty())
            continue;
        cleaned.push_back(std::move(sanitized));
        if (static_cast<int>(cleaned.size()) >= maxEntries)
            break;
    }

    const juce::ScopedLock scoped(lock);
    entries = std::move(cleaned);
}

void ContributionTimelineStore::addEntry(ContributionTimelineEntry entry)
{
    auto sanitized = sanitize(std::move(entry));
    if (sanitized.isEmpty())
        return;

    const juce::ScopedLock scoped(lock);
    if (static_cast<int>(entries.size()) >= maxEntries)
        return;
    entries.push_back(std::move(sanitized));
}

void ContributionTimelineStore::updateEntry(int index, ContributionTimelineEntry entry)
{
    auto sanitized = sanitize(std::move(entry));
    if (sanitized.isEmpty())
        return;

    const juce::ScopedLock scoped(lock);
    if (!juce::isPositiveAndBelow(index, static_cast<int>(entries.size())))
        return;
    entries[static_cast<size_t>(index)] = std::move(sanitized);
}

void ContributionTimelineStore::removeEntry(int index)
{
    const juce::ScopedLock scoped(lock);
    if (!juce::isPositiveAndBelow(index, static_cast<int>(entries.size())))
        return;
    entries.erase(entries.begin() + index);
}

std::vector<ContributionTimelineEntry> ContributionTimelineStore::getEntries() const
{
    const juce::ScopedLock scoped(lock);
    return entries;
}

int ContributionTimelineStore::size() const
{
    const juce::ScopedLock scoped(lock);
    return static_cast<int>(entries.size());
}

juce::ValueTree ContributionTimelineStore::toValueTree() const
{
    juce::ValueTree tree("ContributionTimeline");
    const juce::ScopedLock scoped(lock);
    for (const auto& entry : entries)
    {
        juce::ValueTree child("Entry");
        child.setProperty("sessionTime", entry.sessionTime, nullptr);
        child.setProperty("contributor", entry.contributor, nullptr);
        child.setProperty("description", entry.description, nullptr);
        tree.appendChild(child, nullptr);
    }
    return tree;
}

void ContributionTimelineStore::fromValueTree(const juce::ValueTree& tree)
{
    std::vector<ContributionTimelineEntry> next;
    if (tree.isValid())
    {
        const auto source = tree.hasType("ContributionTimeline")
            ? tree
            : tree.getChildWithName("ContributionTimeline");
        if (source.isValid())
        {
            for (int index = 0; index < source.getNumChildren(); ++index)
            {
                const auto child = source.getChild(index);
                ContributionTimelineEntry entry;
                entry.sessionTime = child.getProperty("sessionTime").toString();
                entry.contributor = child.getProperty("contributor").toString();
                entry.description = child.getProperty("description").toString();
                next.push_back(std::move(entry));
            }
        }
    }
    setEntries(std::move(next));
}

juce::var ContributionTimelineStore::toJsonVar() const
{
    juce::Array<juce::var> list;
    const juce::ScopedLock scoped(lock);
    for (const auto& entry : entries)
    {
        auto* object = new juce::DynamicObject();
        object->setProperty("sessionTime", entry.sessionTime);
        object->setProperty("contributor", entry.contributor);
        object->setProperty("description", entry.description);
        list.add(juce::var(object));
    }
    return juce::var(list);
}

void ContributionTimelineStore::loadDemoEntries()
{
    setEntries({
        { "00:00", "Blak Marigold", "Laid down the original instrumental bed" },
        { "00:42", "Avery Stone", "First verse melody and lyric pass" },
        { "01:18", "Jordan Reed", "Chorus hook rewrite" },
        { "02:05", "Sam Okonkwo", "Guitar fill into the bridge" },
        { "02:47", "Riley Chen", "Ad-lib stack on final chorus" }
    });
}

bool ContributionTimelineStore::roundTripJsonMatches(const ContributionTimelineStore& store)
{
    ContributionTimelineStore restored;
    restored.fromValueTree(store.toValueTree());

    const auto original = store.getEntries();
    const auto roundTripped = restored.getEntries();
    if (original.size() != roundTripped.size())
        return false;

    const auto originalJson = juce::JSON::toString(store.toJsonVar());
    const auto restoredJson = juce::JSON::toString(restored.toJsonVar());
    return originalJson == restoredJson;
}
