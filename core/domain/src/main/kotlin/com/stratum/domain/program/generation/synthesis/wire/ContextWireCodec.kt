package com.stratum.domain.program.generation.synthesis.wire

import com.stratum.domain.json.JsonArray
import com.stratum.domain.json.JsonObject
import com.stratum.domain.json.jsonArray
import com.stratum.domain.json.jsonBooleanOrNull
import com.stratum.domain.json.jsonNumber
import com.stratum.domain.json.jsonNumberOrNull
import com.stratum.domain.json.jsonObject
import com.stratum.domain.json.jsonString
import com.stratum.domain.json.jsonStringOrNull
import com.stratum.domain.lift.IncrementTier
import com.stratum.domain.lift.FatigueProfile
import com.stratum.domain.lift.MovementPattern
import com.stratum.domain.onboarding.MuscleGroup
import com.stratum.domain.onboarding.SpecializationLevel
import com.stratum.domain.program.generation.context.LiftContext
import com.stratum.domain.program.generation.context.LiftEffectivenessEntry
import com.stratum.domain.program.generation.context.MuscleLengthBias
import com.stratum.domain.program.generation.context.MuscleVolumeSnapshotContext
import com.stratum.domain.program.generation.context.ProgramGenerationContext
import com.stratum.domain.program.generation.context.VolumeCorrelationContext
import com.stratum.domain.program.generation.context.VolumeSnapshotSource
import com.stratum.domain.program.generation.volume.WeeklyVolumeTarget
import com.stratum.domain.program.generation.volume.WeeklyVolumeTargets

private const val MAX_TRAINING_DAYS_PER_WEEK = 6
private const val MAX_CYCLE_LENGTH = 14
private const val MAX_SESSION_LENGTH_MINUTES = 240
private const val MAX_MUSCLE_ENTRIES = 30
private const val MAX_LIFT_ENTRIES = 500
private const val MAX_WEEKLY_TARGET_SETS = 100.0
private const val MAX_INCREMENT_TIERS = 64

private fun requireBoundedInt(value: Int, name: String, min: Int, max: Int): Int {
    require(value in min..max) { "$name must be in $min..$max (was $value)" }
    return value
}

private fun requireBoundedTarget(value: Double, name: String): Double {
    require(value.isFinite() && value in 0.0..MAX_WEEKLY_TARGET_SETS) {
        "$name must be in 0.0..$MAX_WEEKLY_TARGET_SETS (was $value)"
    }
    return value
}

private fun <T> Map<String, T>.requireBoundedSize(name: String, maxEntries: Int): Map<String, T> {
    require(size <= maxEntries) { "$name exceeds maximum size of $maxEntries" }
    return this
}

private fun <T> List<T>.requireBoundedSize(name: String, maxItems: Int): List<T> {
    require(size <= maxItems) { "$name exceeds maximum size of $maxItems" }
    return this
}

// region Weekly targets

internal fun encodeWeeklyTargets(targets: WeeklyVolumeTargets): String =
    jsonObject(
        targets.map { (muscle, target) ->
            muscle to
                jsonObject(
                    "min" to jsonNumber(target.min),
                    "aim" to jsonNumber(target.aim),
                    "max" to jsonNumber(target.max),
                )
        },
    )

internal fun decodeWeeklyTargets(obj: JsonObject): WeeklyVolumeTargets =
    obj.entries.requireBoundedSize("weeklyTargets", MAX_MUSCLE_ENTRIES).mapValues { (_, value) ->
        val t = value.requireAsObject("weeklyTargets entry")
        WeeklyVolumeTarget(
            min = requireBoundedTarget(t.requireDouble("min"), "weeklyTargets.min"),
            aim = requireBoundedTarget(t.requireDouble("aim"), "weeklyTargets.aim"),
            max = requireBoundedTarget(t.requireDouble("max"), "weeklyTargets.max"),
        )
    }

// endregion

// region Context

internal fun encodeContext(context: ProgramGenerationContext): String =
    jsonObject(
        buildList {
            add("trainingAge" to jsonString(context.trainingAge))
            add("lastTrained" to jsonStringOrNull(context.lastTrained))
            add("sessionLengthMinutes" to jsonNumberOrNull(context.sessionLengthMinutes))
            add("trainingDaysPerWeek" to jsonNumber(context.trainingDaysPerWeek))
            add(
                "specialization" to
                    jsonObject(
                        context.specialization.map { (muscle, level) ->
                            muscle.name to jsonString(level.name)
                        },
                    ),
            )
            add(
                "liftsById" to
                    jsonObject(
                        context.liftsById.map { (id, lift) -> id to encodeLiftContext(lift) },
                    ),
            )
            add(
                "muscleVolumeSnapshotsByMuscle" to
                    jsonObject(
                        context.muscleVolumeSnapshotsByMuscle.map { (muscle, snap) ->
                            muscle to encodeMuscleVolumeSnapshot(snap)
                        },
                    ),
            )
            add(
                "volumeCorrelationsByMuscle" to
                    jsonObject(
                        context.volumeCorrelationsByMuscle.map { (muscle, corr) ->
                            muscle to encodeVolumeCorrelation(corr)
                        },
                    ),
            )
            add("enabledLiftIds" to jsonArray(context.enabledLiftIds.map { jsonString(it) }))
            add(
                "movementPatternByLiftId" to
                    jsonObject(
                        context.movementPatternByLiftId.map { (id, pattern) ->
                            id to jsonStringOrNull(pattern?.name)
                        },
                    ),
            )
            add(
                "liftEffectivenessByLiftId" to
                    jsonObject(
                        context.liftEffectivenessByLiftId.map { (id, entry) ->
                            id to encodeLiftEffectiveness(entry)
                        },
                    ),
            )
            // Optional cycle-space rest pattern (6-day 7/8 slot, PR6+). Omitted when unset so
            // older clients stay compatible.
            context.restSlotIndices?.let { rests ->
                add("restSlotIndices" to jsonArray(rests.sorted().map { jsonNumber(it) }))
            }
            context.cycleLength?.let { length ->
                add("cycleLength" to jsonNumber(length))
            }
        },
    )

internal fun decodeContext(obj: JsonObject): ProgramGenerationContext {
    val sessionLength =
        obj.optionalInt("sessionLengthMinutes")?.let {
            requireBoundedInt(it, "sessionLengthMinutes", 1, MAX_SESSION_LENGTH_MINUTES)
        }
    val trainingDays =
        requireBoundedInt(
            obj.requireInt("trainingDaysPerWeek"),
            "trainingDaysPerWeek",
            1,
            MAX_TRAINING_DAYS_PER_WEEK,
        )
    val cycleLength =
        obj.optionalInt("cycleLength")?.let {
            requireBoundedInt(it, "cycleLength", 1, MAX_CYCLE_LENGTH)
        }
    val restSlotIndices =
        obj["restSlotIndices"]?.asArrayOrNull()?.values?.requireBoundedSize("restSlotIndices", MAX_CYCLE_LENGTH)?.map {
            requireBoundedInt(
                it.asIntOrNull() ?: error("Expected int in restSlotIndices"),
                "restSlotIndices[]",
                0,
                MAX_CYCLE_LENGTH - 1,
            )
        }?.toSet()

    return ProgramGenerationContext(
        trainingAge = obj.requireString("trainingAge"),
        lastTrained = obj.optionalString("lastTrained"),
        sessionLengthMinutes = sessionLength,
        trainingDaysPerWeek = trainingDays,
        specialization =
            obj.requireObject("specialization").entries
                .requireBoundedSize("specialization", MAX_MUSCLE_ENTRIES)
                .mapKeys { (k, _) ->
                    enumValueOf<MuscleGroup>(k)
                }.mapValues { (_, v) ->
                    enumValueOf<SpecializationLevel>(
                        v.asStringOrNull() ?: error("Expected specialization level string"),
                    )
                },
        liftsById =
            obj.requireObject("liftsById").entries
                .requireBoundedSize("liftsById", MAX_LIFT_ENTRIES)
                .mapValues { (_, v) ->
                    decodeLiftContext(v.requireAsObject("liftsById entry"))
                },
        muscleVolumeSnapshotsByMuscle =
            obj.requireObject("muscleVolumeSnapshotsByMuscle").entries
                .requireBoundedSize("muscleVolumeSnapshotsByMuscle", MAX_MUSCLE_ENTRIES)
                .mapValues { (_, v) ->
                    decodeMuscleVolumeSnapshot(v.requireAsObject("snapshot"))
                },
        volumeCorrelationsByMuscle =
            obj.requireObject("volumeCorrelationsByMuscle").entries
                .requireBoundedSize("volumeCorrelationsByMuscle", MAX_MUSCLE_ENTRIES)
                .mapValues { (_, v) ->
                    decodeVolumeCorrelation(v.requireAsObject("correlation"))
                },
        enabledLiftIds =
            obj.requireArray("enabledLiftIds").values
                .requireBoundedSize("enabledLiftIds", MAX_LIFT_ENTRIES)
                .map {
                    it.asStringOrNull() ?: error("Expected string lift id")
                }.toSet(),
        movementPatternByLiftId =
            obj.requireObject("movementPatternByLiftId").entries
                .requireBoundedSize("movementPatternByLiftId", MAX_LIFT_ENTRIES)
                .mapValues { (_, v) ->
                    if (v.isNull()) {
                        null
                    } else {
                        enumValueOf<MovementPattern>(
                            v.asStringOrNull() ?: error("Expected pattern string or null"),
                        )
                    }
                },
        liftEffectivenessByLiftId =
            obj.requireObject("liftEffectivenessByLiftId").entries
                .requireBoundedSize("liftEffectivenessByLiftId", MAX_LIFT_ENTRIES)
                .mapValues { (_, v) ->
                    decodeLiftEffectiveness(v.requireAsObject("effectiveness"))
                },
        restSlotIndices = restSlotIndices,
        cycleLength = cycleLength,
    )
}

private fun encodeLiftContext(lift: LiftContext): String =
    jsonObject(
        "id" to jsonString(lift.id),
        "name" to jsonString(lift.name),
        "movementPattern" to jsonStringOrNull(lift.movementPattern?.name),
        "movementPatterns" to jsonArray(lift.movementPatterns.map { jsonString(it.name) }),
        "primaryMuscles" to jsonArray(lift.primaryMuscles.map { jsonString(it.name) }),
        "secondaryMuscles" to jsonArray(lift.secondaryMuscles.map { jsonString(it.name) }),
        "mainstream" to jsonBooleanOrNull(lift.mainstream),
        "progressTrend" to jsonStringOrNull(lift.progressTrend),
        "proven" to jsonBooleanOrNull(lift.proven),
        "sessionCount" to jsonNumberOrNull(lift.sessionCount),
        "effectivenessRank" to jsonNumberOrNull(lift.effectivenessRank),
        "effectivenessEvidence" to jsonStringOrNull(lift.effectivenessEvidence),
        "fatigueDecaySlope" to jsonNumberOrNull(lift.fatigueDecaySlope),
        "fatigueDecayIntercept" to jsonNumberOrNull(lift.fatigueDecayIntercept),
        "muscleLengthBias" to jsonStringOrNull(lift.muscleLengthBias?.name),
        "equipment" to jsonStringOrNull(lift.equipment),
        "fatigueProfile" to jsonString(lift.fatigueProfile.name),
        "incrementTiers" to jsonArray(lift.incrementTiers.map { encodeIncrementTier(it) }),
        "estimatedOneRm" to encodeWeightOrNull(lift.estimatedOneRm),
    )

private fun decodeLiftContext(obj: JsonObject): LiftContext =
    LiftContext(
        id = obj.requireString("id"),
        name = obj.requireString("name"),
        movementPattern = obj.optionalString("movementPattern")?.let { enumValueOf<MovementPattern>(it) },
        movementPatterns =
            obj.requireArray("movementPatterns").values
                .requireBoundedSize("movementPatterns", MAX_MUSCLE_ENTRIES)
                .map {
                    enumValueOf<MovementPattern>(it.asStringOrNull() ?: error("Expected pattern"))
                }.toSet(),
        primaryMuscles =
            obj.requireArray("primaryMuscles").values
                .requireBoundedSize("primaryMuscles", MAX_MUSCLE_ENTRIES)
                .map {
                    enumValueOf<MuscleGroup>(it.asStringOrNull() ?: error("Expected muscle"))
                }.toSet(),
        secondaryMuscles =
            obj.requireArray("secondaryMuscles").values
                .requireBoundedSize("secondaryMuscles", MAX_MUSCLE_ENTRIES)
                .map {
                    enumValueOf<MuscleGroup>(it.asStringOrNull() ?: error("Expected muscle"))
                }.toSet(),
        mainstream = obj.optionalBoolean("mainstream"),
        progressTrend = obj.optionalString("progressTrend"),
        proven = obj.optionalBoolean("proven"),
        sessionCount = obj.optionalInt("sessionCount"),
        effectivenessRank = obj.optionalInt("effectivenessRank"),
        effectivenessEvidence = obj.optionalString("effectivenessEvidence"),
        fatigueDecaySlope = obj.optionalDouble("fatigueDecaySlope"),
        fatigueDecayIntercept = obj.optionalDouble("fatigueDecayIntercept"),
        muscleLengthBias = obj.optionalString("muscleLengthBias")?.let { enumValueOf<MuscleLengthBias>(it) },
        equipment = obj.optionalString("equipment"),
        fatigueProfile =
            obj.optionalString("fatigueProfile")
                ?.let { FatigueProfile.parseOrNull(it) }
                ?: FatigueProfile.Low,
        incrementTiers =
            (obj["incrementTiers"] as? JsonArray)?.values
                ?.requireBoundedSize("incrementTiers", MAX_INCREMENT_TIERS)
                ?.map {
                    decodeIncrementTier(it.requireAsObject("incrementTier"))
                } ?: emptyList(),
        estimatedOneRm = decodeWeightOrNull(obj["estimatedOneRm"]),
    )

private fun encodeIncrementTier(tier: IncrementTier): String =
    jsonObject(
        "lowerBound" to encodeWeight(tier.lowerBound),
        "upperBound" to encodeWeightOrNull(tier.upperBound),
        "increment" to encodeWeight(tier.increment),
    )

private fun decodeIncrementTier(obj: JsonObject): IncrementTier =
    IncrementTier(
        lowerBound = decodeWeight(obj.requireObject("lowerBound")),
        upperBound = decodeWeightOrNull(obj["upperBound"]),
        increment = decodeWeight(obj.requireObject("increment")),
    )

private fun encodeMuscleVolumeSnapshot(snap: MuscleVolumeSnapshotContext): String =
    jsonObject(
        "muscle" to jsonString(snap.muscle),
        "retentionFloorMv" to jsonNumber(snap.retentionFloorMv),
        "paretoVolumePv" to jsonNumber(snap.paretoVolumePv),
        "recoverabilityCeilingRc" to jsonNumber(snap.recoverabilityCeilingRc),
        "growthEntryFloor" to jsonNumber(snap.growthEntryFloor),
        "maintenanceCeiling" to jsonNumber(snap.maintenanceCeiling),
        "posture" to jsonStringOrNull(snap.posture),
        "observedDoseMax" to jsonNumberOrNull(snap.observedDoseMax),
        "observedDoseMedian" to jsonNumberOrNull(snap.observedDoseMedian),
        "source" to jsonString(snap.source.name),
    )

private fun decodeMuscleVolumeSnapshot(obj: JsonObject): MuscleVolumeSnapshotContext =
    MuscleVolumeSnapshotContext(
        muscle = obj.requireString("muscle"),
        retentionFloorMv = obj.requireDouble("retentionFloorMv"),
        paretoVolumePv = obj.requireDouble("paretoVolumePv"),
        recoverabilityCeilingRc = obj.requireDouble("recoverabilityCeilingRc"),
        growthEntryFloor = obj.requireDouble("growthEntryFloor"),
        maintenanceCeiling = obj.requireDouble("maintenanceCeiling"),
        posture = obj.optionalString("posture"),
        observedDoseMax = obj.optionalDouble("observedDoseMax"),
        observedDoseMedian = obj.optionalDouble("observedDoseMedian"),
        source = enumValueOf<VolumeSnapshotSource>(obj.requireString("source")),
    )

private fun encodeVolumeCorrelation(corr: VolumeCorrelationContext): String =
    jsonObject(
        "muscle" to jsonString(corr.muscle),
        "correlationSlope" to jsonNumber(corr.correlationSlope),
        "evidence" to jsonString(corr.evidence),
    )

private fun decodeVolumeCorrelation(obj: JsonObject): VolumeCorrelationContext =
    VolumeCorrelationContext(
        muscle = obj.requireString("muscle"),
        correlationSlope = obj.requireDouble("correlationSlope"),
        evidence = obj.requireString("evidence"),
    )

private fun encodeLiftEffectiveness(entry: LiftEffectivenessEntry): String =
    jsonObject(
        "liftId" to jsonString(entry.liftId),
        "pattern" to jsonString(entry.pattern.name),
        "rank" to jsonNumber(entry.rank),
        "effectivenessScore" to jsonNumberOrNull(entry.effectivenessScore),
        "evidence" to jsonString(entry.evidence),
    )

private fun decodeLiftEffectiveness(obj: JsonObject): LiftEffectivenessEntry =
    LiftEffectivenessEntry(
        liftId = obj.requireString("liftId"),
        pattern = enumValueOf<MovementPattern>(obj.requireString("pattern")),
        rank = obj.requireInt("rank"),
        effectivenessScore = obj.optionalDouble("effectivenessScore"),
        evidence = obj.requireString("evidence"),
    )

// endregion
